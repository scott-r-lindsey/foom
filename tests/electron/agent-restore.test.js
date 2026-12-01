const { sizeTileBoard } = require("./tile-fixture.js");
const { evidencePath } = require("../helpers/evidence.js");
const { gitSync: isolatedGit } = require("../helpers/git.js");
const { test } = require("./test-shard.js");
const assert = require("node:assert/strict");
const path = require("node:path");
const { mkdir, mkdtemp, readFile, realpath, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { deadline, expect } = require("./test-policy.js");
const {
  FAKE_ORCHESTRATED_CLAUDE,
  boardPage,
  approvalPage,
  clickApproval,
  confirmationPage,
  launchApp,
  quitAndWait,
  removeAfterApps,
} = require("./harness.js");

for (const { agent, linked, replaced, transient, declined } of [
  { agent: "claude", linked: false },
  { agent: "codex", linked: false },
  { agent: "claude", linked: true },
  { agent: "claude", linked: true, replaced: true },
  { agent: "claude", transient: true },
  { agent: "claude", declined: true },
])
  test(`restores running ${agent}${linked ? " in a linked worktree" : ""}${replaced ? " with a replaced checkout" : ""}${transient ? " with transient child checks" : ""}${declined ? " after declining manual Resume" : ""}, shell and orchestrator children across windows`, {
    timeout: deadline(90000),
    skip: process.platform === "win32" && "The fake CLI is a POSIX executable",
  }, async (context) => {
    const { chmod, symlink } = require("node:fs/promises");
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "foom-launch-restore-")));
    removeAfterApps(context, root);
    const bin = path.join(root, "bin");
    const home = path.join(root, "home");
    const repo = path.join(root, "repo");
    const profile = path.join(root, "profile");
    const credentials = path.join(root, "credentials");
    await Promise.all([mkdir(bin), mkdir(home), mkdir(repo)]);
    await symlink(process.execPath, path.join(bin, "node"));
    isolatedGit(["init", "-q", "-b", "main", repo]);
    isolatedGit([
      "-C",
      repo,
      "-c",
      "user.name=Foom",
      "-c",
      "user.email=foom@example.com",
      "commit",
      "--allow-empty",
      "-qm",
      "init",
    ]);
    const parentCheckout = linked ? path.join(root, "linked-parent") : repo;
    const parentName = path.basename(parentCheckout);
    if (linked) isolatedGit(["-C", repo, "worktree", "add", "-b", "parent-topic", parentCheckout]);
    let fake = FAKE_ORCHESTRATED_CLAUDE;
    if (agent === "codex")
      fake = fake
        .replace("2.1.296 (Claude Code)", "codex-cli 0.161.0")
        .replace("--mcp-config <configs...>", "-c, --config <value>");
    fake += `
const conversation = "saved-" + path.basename(process.cwd());
const payload = ${JSON.stringify(agent)} === "claude"
  ? { session_id: conversation, hook_event_name: "Stop" }
  : { "thread-id": conversation, "turn-id": "turn", type: "agent-turn-complete" };
const req = require("node:http").request(process.env.FOOM_HOOK_URL, { method: "POST", headers: { Authorization: process.env.FOOM_TOKEN, "X-Foom-Session": process.env.FOOM_SESSION, "Content-Type": "application/json", "X-Foom-Channel": process.env[${JSON.stringify(agent === "codex" ? "FOOM_CHANNEL_notify" : "FOOM_CHANNEL_lifecycle")}] } }, res => res.resume());
req.on("error", () => process.exit(1));
req.end(JSON.stringify(payload));
`;
    await writeFile(path.join(bin, agent), fake);
    await chmod(path.join(bin, agent), 0o755);
    const options = {
      fixture: "agent",
      home,
      args: [`--user-data-dir=${profile}`],
      env: {
        HOME: home,
        PATH: bin,
        TEST_FAKE_CREDENTIALS: credentials,
      },
    };
    const app = await launchApp(context, options);
    const first = await boardPage(app);
    await app.evaluate(({ dialog }, repo) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [repo] });
    }, repo);
    await first.evaluate(async () => {
      await window.desktop.addRepository();
    });
    const rows = (page) => page.evaluate(async () => (await window.desktop.workspace()).terminals);
    await first.evaluate(
      ({ repo, agent, parentCheckout }) =>
        window.desktop.sidebarCommand({
          kind: "launch",
          repository: repo,
          worktree: parentCheckout,
          run: agent,
        }),
      { repo, agent, parentCheckout },
    );
    await expect
      .poll(() => rows(first))
      .toMatchObject([{ conversationId: `saved-${parentName}`, exited: false }]);
    const parentId = (await rows(first))[0].id;
    await first.evaluate((id) => {
      void window.desktop.sidebarCommand({ kind: "make-orchestrator", id });
    }, parentId);
    const grantPage = await approvalPage(app);
    await clickApproval(
      grantPage,
      grantPage.getByRole("button", { name: "Approve · Make orchestrator", exact: true }),
    );
    await expect.poll(async () => (await rows(first))[0].orchestration?.active).toBe(true);
    const readCredentials = async (name) =>
      JSON.parse(await readFile(`${credentials}.${name}`, "utf8"));
    const oldParent = await readCredentials(parentName);
    const call = async (parent, method, params = {}) => {
      const response = await fetch(parent.controlUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${parent.controlToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ version: 1, instanceId: parent.instanceId, method, params }),
      });
      assert.equal(response.status, 200);
      return (await response.json()).result;
    };
    const tree = await call(oldParent, "create_worktree", {
      branch: "child",
      idempotencyKey: "tree",
    });
    const child = await call(oldParent, "launch", {
      worktreeId: tree.resultId,
      agent,
      idempotencyKey: "child",
    });
    assert.equal(child.status, "succeeded");
    const childId = child.resultId;
    await expect
      .poll(async () => (await rows(first)).find((row) => row.id === childId)?.conversationId)
      .toBe("saved-child");
    const exitedTree = await call(oldParent, "create_worktree", {
      branch: "exited-child",
      idempotencyKey: "exited-tree",
    });
    const exitedChild = await call(oldParent, "launch", {
      worktreeId: exitedTree.resultId,
      agent,
      idempotencyKey: "exited-child",
    });
    assert.equal(exitedChild.status, "succeeded");
    await expect
      .poll(
        async () =>
          (await rows(first)).find((row) => row.id === exitedChild.resultId)?.conversationId,
      )
      .toBe("saved-exited-child");
    await call(oldParent, "stop", {
      id: exitedChild.resultId,
      idempotencyKey: "stop-before-restart",
    });
    await expect
      .poll(async () => (await rows(first)).find((row) => row.id === exitedChild.resultId)?.exited)
      .toBe(true);
    await sizeTileBoard(app, first);
    // Persist both assignments, including an exited screen that cannot survive quit.
    await first.locator(`[data-drag-session="${exitedChild.resultId}"]`).click();
    await expect(
      first.locator('.terminal-tile[data-exited="true"][data-empty="false"]'),
    ).toHaveCount(1);
    await first.evaluate(() => window.desktop.appMenu.execute("split-right"));
    await first.locator(`[data-drag-session="${parentId}"]`).click();
    await expect(
      first.locator('.terminal-tile[data-exited="true"][data-empty="false"]'),
    ).toHaveCount(1);
    const unusedTree = await call(oldParent, "create_worktree", {
      branch: "unused-child",
      idempotencyKey: "unused-tree",
    });
    const oldChild = await readCredentials("child");
    await first.evaluate(() => window.desktop.appMenu.execute("new-window"));
    let second;
    await expect
      .poll(() => {
        second = app
          .windows()
          .find((page) => page !== first && page.url() === "app://bundle/index.html");
        return Boolean(second);
      })
      .toBe(true);
    await second.getByRole("button", { name: "Actions for Home shell", exact: true }).click();
    await second.getByRole("menuitem", { name: "New shell", exact: true }).click();
    await expect
      .poll(async () => (await rows(second)).filter((row) => row.agent === "shell").length)
      .toBe(1);
    const shellId = (await rows(second)).find((row) => row.agent === "shell").id;
    const firstId = await first.evaluate(() => window.desktop.windows.id);
    const secondId = await second.evaluate(() => window.desktop.windows.id);
    const quit = async (current) =>
      quitAndWait(current, async () => {
        await current.evaluate(({ app }) => app.quit());
        let dialog;
        await expect
          .poll(async () => {
            for (const candidate of current
              .windows()
              .filter((window) => window.url() === "app://confirmation/confirmation.html")) {
              if (await candidate.getByRole("button", { name: "Stop all and quit" }).count()) {
                dialog = candidate;
                return true;
              }
            }
            return false;
          })
          .toBe(true);
        await dialog.getByRole("button", { name: "Stop all and quit" }).click();
      });
    await quit(app);
    const saved = JSON.parse(await readFile(path.join(profile, "sessions.json"), "utf8"));
    assert.equal(saved.filter((row) => row.running).length, 3);
    assert.ok(saved.find((row) => row.id === parentId).orchestrator.identity);
    if (replaced) {
      isolatedGit(["-C", repo, "worktree", "remove", parentCheckout]);
      isolatedGit(["-C", repo, "worktree", "add", parentCheckout, "parent-topic"]);
    }
    const childIds = [childId, exitedChild.resultId];
    const childPaths = saved.filter((row) => childIds.includes(row.id)).map((row) => row.worktree);
    const restored = await launchApp(context, {
      ...options,
      fixture: "restored",
      ...(transient ? { restoreFixture: { failChildChecks: childPaths } } : {}),
      ...(declined ? { restoreFixture: { holdDiscovery: true } } : {}),
    });
    let pages;
    await expect
      .poll(() => {
        pages = restored.windows().filter((page) => page.url() === "app://bundle/index.html");
        return pages.length;
      })
      .toBe(2);
    const page = pages[0];
    if (declined) {
      try {
        // Another live agent makes Resume require checkout-sharing consent.
        await page.evaluate(
          (repo) =>
            window.desktop.sidebarCommand({
              kind: "launch",
              repository: repo,
              worktree: repo,
              run: "claude",
            }),
          repo,
        );
        const armed = await page.evaluate((id) => {
          const armed = new Promise((resolve) => {
            const unsubscribe = window.desktop.confirmations.subscribe((arm) => {
              if (!arm) return;
              unsubscribe();
              resolve(arm.label);
            });
          });
          window.manualResume = window.desktop.sidebarCommand({ kind: "resume", id });
          return Promise.race([armed, window.manualResume.then(() => null)]);
        }, parentId);
        assert.equal(armed, "Click again for multiple agents here");
        await restored.evaluate(() => globalThis.restoreFixture.release());
        await page.evaluate(async () => {
          await window.desktop.confirmations.cancel();
          await window.manualResume;
        });
        await expect
          .poll(
            async () =>
              (await rows(page)).find((row) => row.id === parentId)?.orchestration?.active,
          )
          .toBe(true);
        await expect
          .poll(async () => (await rows(page)).filter((row) => childIds.includes(row.id)))
          .toMatchObject(childIds.map(() => ({ orchestration: { parentId } })));
      } finally {
        await restored.evaluate(() => globalThis.restoreFixture.release());
      }
      await quit(restored);
      const persisted = JSON.parse(await readFile(path.join(profile, "sessions.json"), "utf8"));
      assert.deepEqual(
        persisted.filter((row) => childIds.includes(row.id)).map((row) => row.parentId),
        [parentId, parentId],
      );
      return;
    }
    if (transient) {
      await expect
        .poll(() => restored.evaluate(() => globalThis.restoreFixture.completed))
        .toBe(true);
      assert.deepEqual(
        (await restored.evaluate(() => globalThis.restoreFixture.failedChecks)).sort(),
        childPaths.sort(),
      );
      const restoredRows = await rows(page);
      assert.equal(restoredRows.find((row) => row.id === parentId).orchestration?.active, true);
      for (const id of childIds)
        assert.equal(restoredRows.find((row) => row.id === id).orchestration, undefined);
      assert.equal(restoredRows.find((row) => row.id === childId).exited, false);
      await quit(restored);
      const after = JSON.parse(await readFile(path.join(profile, "sessions.json"), "utf8"));
      assert.deepEqual(
        after.filter((row) => childIds.includes(row.id)).map((row) => row.parentId),
        [parentId, parentId],
      );
      const childProofs = (records) =>
        records
          .find((row) => row.id === parentId)
          .orchestrator.worktrees.filter((tree) => childPaths.includes(tree.path))
          .sort((left, right) => left.path.localeCompare(right.path));
      assert.deepEqual(childProofs(after), childProofs(saved));
      const retried = await launchApp(context, { ...options, fixture: "restored" });
      const retryPage = await boardPage(retried);
      await expect
        .poll(async () => (await rows(retryPage)).filter((row) => childIds.includes(row.id)))
        .toMatchObject(
          childIds.map(() => ({ orchestration: { role: "child", parentId, takenOver: false } })),
        );
      return;
    }
    if (replaced) {
      await expect
        .poll(async () => (await rows(page)).find((row) => row.id === parentId))
        .toMatchObject({ exited: true, dormant: true, roleNotRestored: true });
      assert.equal(
        (await rows(page)).find((row) => row.id === parentId).orchestration?.active,
        undefined,
      );
      await expect.poll(async () => (await rows(page)).filter((row) => !row.exited).length).toBe(2);
      assert.deepEqual(
        await readCredentials(parentName),
        oldParent,
        "replaced checkout was never spawned with authority",
      );
      return;
    }
    await expect
      .poll(async () => (await rows(page)).filter((row) => !row.exited && !row.dormant).length)
      .toBe(3);
    // PTY registration precedes the fake agent writing its per-launch credentials.
    // Wait for both new processes rather than reading the previous launch's files.
    const waitForCredentials = async (name, previous) => {
      await expect
        .poll(async () => {
          try {
            return (await readCredentials(name)).controlToken !== previous.controlToken;
          } catch {
            return false; // The fixture may be in the middle of rewriting the file.
          }
        })
        .toBe(true);
      return readCredentials(name);
    };
    // Exited records retain their row, but no saved board assignment.
    for (const window of pages) {
      await expect(window.locator(`[data-drag-session="${exitedChild.resultId}"]`)).toHaveCount(1);
      await expect(
        window.locator('.terminal-tile[data-exited="true"][data-empty="false"]'),
      ).toHaveCount(0);
    }
    if (agent === "claude") {
      let ownerPage;
      for (const candidate of pages) {
        if ((await candidate.evaluate(() => window.desktop.windows.id)) === firstId)
          ownerPage = candidate;
      }
      assert.ok(ownerPage);
      // Pause only fixture snapshot delivery, then reload the restored board. The
      // real attachment still runs, but cannot satisfy the first-frame gate yet.
      await restored.evaluate(({ webContents }) => {
        globalThis.restoreStreams = [];
        globalThis.resumeRestoreStreams = [];
        for (const contents of webContents.getAllWebContents()) {
          const send = contents.send.bind(contents);
          contents.send = (channel, ...args) => {
            if (channel === "terminal:data")
              globalThis.restoreStreams.push(() => send(channel, ...args));
            else send(channel, ...args);
          };
          globalThis.resumeRestoreStreams.push(() => {
            contents.send = send;
          });
        }
      });
      try {
        await ownerPage.reload();
        await expect(ownerPage.locator(".tile-restoring").first()).toBeVisible();
        await expect
          .poll(() => restored.evaluate(() => globalThis.restoreStreams.length))
          .toBeGreaterThan(0);
        await expect(
          ownerPage.locator('.terminal-tile[data-empty="false"] .tile-restoring'),
        ).toHaveCount(await ownerPage.locator('.terminal-tile[data-empty="false"]').count());
        for (const theme of ["eclipse-light", "eclipse-dark"]) {
          await ownerPage.evaluate(
            (interfaceTheme) => window.desktop.saveSetup({ interfaceTheme }),
            theme,
          );
          await expect(ownerPage.locator(".tile-restoring").first()).toBeVisible();
          await expect
            .poll(() => ownerPage.evaluate(() => document.documentElement.style.colorScheme))
            .toBe(theme === "eclipse-light" ? "light" : "dark");
          if (process.env.FOOM_RESTORE_SCREENSHOTS) {
            await mkdir(evidencePath("restore_screenshots"), { recursive: true });
            await ownerPage.screenshot({
              path: evidencePath(path.join(evidencePath("restore_screenshots"), `${theme}.png`)),
            });
          }
        }
      } finally {
        await restored.evaluate(() => {
          for (const resume of globalThis.resumeRestoreStreams) resume();
          for (const send of globalThis.restoreStreams) send();
        });
      }
      await expect(ownerPage.locator(".tile-restoring")).toHaveCount(0);
    }
    const newParent = await waitForCredentials(parentName, oldParent);
    // The role is re-granted from main's store; the resumed agent gets no launch prompt.
    assert.ok(
      !newParent.args.includes("--"),
      "resumed parent receives no positional launch prompt",
    );
    const restoredChild = await waitForCredentials("child", oldChild);
    assert.ok(restoredChild.args.includes(agent === "claude" ? "--resume" : "resume"));
    assert.ok(restoredChild.args.some((arg) => arg.startsWith("Task from your Foom orchestrator")));
    for (const window of pages) {
      const id = await window.evaluate(() => window.desktop.windows.id);
      assert.ok(id === firstId || id === secondId);
      if (id === secondId) {
        await expect(window.locator(".tile-terminal:visible")).toHaveCount(1);
        await window
          .locator(".xterm-helper-textarea")
          .pressSequentially("echo RESTORED_HOME_SHELL");
        await window.locator(".xterm-helper-textarea").press("Enter");
        await expect
          .poll(() =>
            window.evaluate(async (id) => (await window.desktop.tail(id, 10)).join("\n"), shellId),
          )
          .toContain("RESTORED_HOME_SHELL");
      }
    }
    assert.equal(
      (await call(newParent, "stop", { id: childId, idempotencyKey: "stop-after-restore" })).status,
      "succeeded",
    );
    await expect
      .poll(async () => (await rows(page)).find((row) => row.id === childId)?.exited)
      .toBe(true);
    assert.equal(
      (
        await call(newParent, "remove_worktree", {
          worktreeId: exitedTree.resultId,
          idempotencyKey: "remove-after-restart",
        })
      ).status,
      "pending_confirmation",
    );
    const removal = await approvalPage(restored);
    await expect(removal.getByRole("heading", { name: /exited-child$/ })).toBeVisible();
    await clickApproval(
      removal,
      removal.getByRole("button", { name: "Approve · Remove worktree", exact: true }),
    );
    await expect
      .poll(
        async () =>
          (await call(newParent, "operation_status", { idempotencyKey: "remove-after-restart" }))
            .status,
      )
      .toBe("succeeded");
    assert.ok(
      !isolatedGit(["-C", repo, "worktree", "list", "--porcelain"]).includes(
        "branch refs/heads/exited-child",
      ),
    );
    assert.equal(
      (
        await call(newParent, "launch", {
          worktreeId: unusedTree.resultId,
          agent,
          idempotencyKey: "launch-after-restart",
        })
      ).status,
      "succeeded",
    );
    await expect
      .poll(
        async () => (await rows(page)).find((row) => row.branch === "unused-child")?.conversationId,
      )
      .toBe("saved-unused-child");
    if (agent === "claude") {
      // Disk restoration keeps its established role contract, but does not infer
      // consent to a later manual Resume from this persisted role.
      await page.evaluate((id) => window.desktop.input(id, "q"), parentId);
      await expect
        .poll(async () => (await rows(page)).find((row) => row.id === parentId)?.exited)
        .toBe(true);
      assert.equal(
        (await rows(page)).find((row) => row.id === parentId)?.orchestration?.restoreOnResume,
        undefined,
      );
      const parentRow = page
        .locator(".session-entry")
        .filter({ has: page.locator(`[data-drag-session="${parentId}"]`) });
      await parentRow
        .locator(":scope > .board-row")
        .getByRole("button", { name: /^Actions for/ })
        .click();
      await expect(page.getByRole("menuitem", { name: "Revoke orchestrator" })).toHaveCount(0);
      await page.getByRole("menuitem", { name: /^Resume conversation/ }).click();
      const ordinaryParent = await waitForCredentials(parentName, newParent);
      assert.equal((await call(ordinaryParent, "whoami")).role, "agent");
    }
    const beforeDisabled = await rows(page);
    await page.evaluate(() => window.desktop.saveSetup({ restoreSessions: false }));
    await quit(restored);
    const disabled = await launchApp(context, { ...options, fixture: "restored" });
    const off = await boardPage(disabled);
    await expect
      .poll(() => rows(off))
      .toMatchObject(beforeDisabled.map(({ id }) => ({ id, exited: true, dormant: true })));
  });

async function savedShells(context, ids) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "foom-quit-restore-")));
  removeAfterApps(context, root);
  const sessions = path.join(root, "sessions.json");
  const shell = { agent: "shell", home: true, repository: root, worktree: root, branch: null };
  await writeFile(sessions, JSON.stringify(ids.map((id) => ({ ...shell, id, running: true }))));
  return {
    sessions,
    options: { fixture: "restored", home: root, args: [`--user-data-dir=${root}`] },
  };
}

async function quitDialog(app) {
  await app.evaluate(({ app }) => app.quit());
  return confirmationPage(app, /^Quit with .* terminals? running\?$/);
}

test("an automatically restarted agy child without a parent retains delegation provenance", {
  timeout: deadline(90000),
  skip: process.platform === "win32" && "The fake CLI is a POSIX executable",
}, async (context) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "foom-agy-restore-")));
  removeAfterApps(context, root);
  const profile = path.join(root, "profile");
  const bin = path.join(root, "bin");
  const home = path.join(root, "home");
  const launches = path.join(root, "launches");
  const sessions = path.join(profile, "sessions.json");
  await Promise.all([mkdir(bin), mkdir(home)]);
  await writeFile(
    path.join(bin, "agy"),
    `#!/bin/sh
case "$1" in
  --version) printf '%s\\n' '1.2.13'; exit 0 ;;
  --help) printf '%s\\n' '--conversation <id> --prompt-interactive <prompt>' >&2; exit 2 ;;
  --conversation) ;;
  *) exit 1 ;;
esac
printf '%s %s\\n' "$1" "$2" >> "$TEST_AGY_LAUNCHES"
printf '%s\\n' 'Fake Antigravity ready'
while IFS= read -r line; do :; done
`,
    { mode: 0o755 },
  );
  const options = {
    home,
    args: [`--user-data-dir=${profile}`],
    env: { PATH: bin, TEST_AGY_LAUNCHES: launches },
  };
  const initial = await launchApp(context, { ...options, fixture: "repository" });
  const initialPage = await boardPage(initial);
  const repository = await initialPage.evaluate(
    async () => (await window.desktop.workspace()).repositories[0].path,
  );
  await initialPage.evaluate(() => window.desktop.saveSetup({ blockAgyDelegation: false }));
  await quitAndWait(initial, () => initial.evaluate(({ app }) => app.quit()));
  isolatedGit([
    "-C",
    repository,
    "-c",
    "user.name=Foom",
    "-c",
    "user.email=foom@example.com",
    "commit",
    "--allow-empty",
    "-qm",
    "init",
  ]);
  const branch = isolatedGit(["-C", repository, "branch", "--show-current"], {
    encoding: "utf8",
  }).trim();
  const id = "saved-agy-child";
  await writeFile(
    sessions,
    JSON.stringify([
      {
        id,
        agent: "agy",
        repository,
        worktree: repository,
        branch,
        conversationId: "saved-conversation",
        running: true,
        parentId: "missing-parent",
      },
    ]),
  );
  const restart = async () => {
    const app = await launchApp(context, { ...options, fixture: "restored", restoreFixture: {} });
    const page = await boardPage(app);
    const rows = () => page.evaluate(async () => (await window.desktop.workspace()).terminals);
    await expect.poll(() => app.evaluate(() => globalThis.restoreFixture.completed)).toBe(true);
    return { app, page, rows };
  };
  const allowed = await restart();
  assert.equal((await allowed.rows()).find((row) => row.id === id)?.exited, false);
  const args = "--conversation saved-conversation\n";
  await expect.poll(() => readFile(launches, "utf8").catch(() => "")).toBe(args);
  await allowed.page.evaluate(() => window.desktop.saveSetup({ blockAgyDelegation: true }));
  await quitAndWait(allowed.app, async () => {
    const dialog = await quitDialog(allowed.app);
    await dialog.getByRole("button", { name: "Stop all and quit" }).click();
  });
  const [saved] = JSON.parse(await readFile(sessions, "utf8"));
  const blocked = await restart();
  assert.deepEqual(
    (await blocked.rows()).map(({ id, dormant, exited }) => ({ id, dormant, exited })),
    [{ id, dormant: true, exited: true }],
  );
  assert.equal(await readFile(launches, "utf8"), args);
  assert.equal(saved.parentId, undefined);
  assert.equal(saved.delegated, true);
  assert.equal(saved.running, true);
});

test("quit preserves a saved shell while startup discovery is stalled", {
  timeout: deadline(90000),
}, async (context) => {
  const { options, sessions } = await savedShells(context, ["saved-shell"]);
  const app = await launchApp(context, { ...options, restoreFixture: { holdDiscovery: true } });
  const child = app.process();
  try {
    await expect
      .poll(() => app.evaluate(() => globalThis.restoreFixture.discoveryWaiting))
      .toBe(true);
    await quitAndWait(app, () => app.evaluate(({ app }) => app.quit()));
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      await app.evaluate(() => globalThis.restoreFixture.release());
  }
  assert.equal(JSON.parse(await readFile(sessions, "utf8"))[0].running, true);
});

for (const outcome of ["confirm", "cancel", "failed shutdown"]) {
  test(`quit during a stalled startup launch preserves saved shells (${outcome})`, {
    timeout: deadline(90000),
  }, async (context) => {
    const ids = ["live-shell", "stalled-shell", "queued-shell"];
    const { options, sessions } = await savedShells(context, ids);
    const app = await launchApp(context, {
      ...options,
      restoreFixture: { holdShell: 2, failShutdown: outcome === "failed shutdown" },
    });
    const child = app.process();
    const board = await boardPage(app);
    try {
      await expect
        .poll(() => app.evaluate(() => globalThis.restoreFixture.shellWaiting))
        .toBe(true);
      const accept = async () => {
        const dialog = await quitDialog(app);
        await dialog.getByRole("button", { name: "Stop all and quit" }).click();
      };
      if (outcome === "confirm") {
        await quitAndWait(app, accept);
        const saved = JSON.parse(await readFile(sessions, "utf8"));
        assert.deepEqual(
          saved.map(({ id, running }) => [id, running]),
          ids.map((id) => [id, true]),
        );
        const restored = await launchApp(context, options);
        await expect
          .poll(async () => {
            const page = await boardPage(restored);
            const { terminals } = await page.evaluate(() => window.desktop.workspace());
            return terminals.filter((row) => !row.exited && !row.dormant).map((row) => row.id);
          })
          .toEqual(ids);
      } else {
        if (outcome === "cancel") {
          const dialog = await quitDialog(app);
          await dialog.getByRole("button", { name: "Cancel" }).click();
        } else {
          await accept();
          await expect
            .poll(() => app.evaluate(() => globalThis.restoreFixture.shutdownWaiting))
            .toBe(true);
        }
        await app.evaluate(() => globalThis.restoreFixture.releaseShell());
        if (outcome === "failed shutdown") {
          await expect
            .poll(() => app.evaluate(() => globalThis.restoreFixture.shellPrepared))
            .toBe(true);
          assert.deepEqual(await app.evaluate(() => globalThis.restoreFixture.spawns), [
            "live-shell",
          ]);
          await app.evaluate(() => globalThis.restoreFixture.failShutdown());
          await expect
            .poll(() => app.evaluate(() => globalThis.restoreFixture.quitFailed))
            .toBe(true);
        }
        await expect
          .poll(async () => {
            const { terminals } = await board.evaluate(() => window.desktop.workspace());
            return terminals.filter((row) => !row.exited && !row.dormant).map((row) => row.id);
          })
          .toEqual(ids);
        await board.evaluate(() => window.desktop.kill("queued-shell"));
        await expect
          .poll(async () => {
            const { terminals } = await board.evaluate(() => window.desktop.workspace());
            return terminals.some((row) => row.id === "queued-shell");
          })
          .toBe(false);
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        await app.evaluate(() => {
          globalThis.restoreFixture.releaseShell();
          globalThis.restoreFixture.failShutdown?.();
        });
      }
    }
  });
}

test("failed quit refuses a restored agent when its checkout changes during the spawn pause", {
  timeout: deadline(90000),
  skip: process.platform === "win32" && "The fake CLI is a POSIX executable",
}, async (context) => {
  const { chmod, symlink } = require("node:fs/promises");
  const { options, sessions } = await savedShells(context, ["live-shell"]);
  const root = options.home;
  const repo = path.join(root, "repo");
  const checkout = path.join(root, "checkout");
  const bin = path.join(root, "bin");
  await mkdir(bin);
  await symlink(process.execPath, path.join(bin, "node"));
  await writeFile(path.join(bin, "claude"), FAKE_ORCHESTRATED_CLAUDE);
  await chmod(path.join(bin, "claude"), 0o755);
  isolatedGit(["init", "-q", "-b", "main", repo]);
  const git = (...args) => isolatedGit(["-C", repo, ...args]);
  git(
    "-c",
    "user.name=Foom",
    "-c",
    "user.email=foom@example.com",
    "commit",
    "--allow-empty",
    "-qm",
    "init",
  );
  git("worktree", "add", "-b", "saved-branch", checkout);
  await writeFile(
    path.join(root, "worktrees.json"),
    JSON.stringify({
      version: 1,
      repositories: [repo],
      managed: [],
    }),
  );
  const saved = JSON.parse(await readFile(sessions, "utf8"));
  const agent = "saved-agent";
  saved.push({
    id: agent,
    agent: "claude",
    repository: repo,
    worktree: checkout,
    branch: "saved-branch",
    conversationId: "saved-conversation",
    running: true,
  });
  await writeFile(sessions, JSON.stringify(saved));
  const app = await launchApp(context, {
    ...options,
    env: { PATH: bin, TEST_FAKE_CREDENTIALS: path.join(root, "credentials") },
    restoreFixture: { holdAgent: agent, failShutdown: true },
  });
  const board = await boardPage(app);
  try {
    await expect.poll(() => app.evaluate(() => globalThis.restoreFixture.agentPrepared)).toBe(true);
    await expect
      .poll(async () => {
        const { terminals } = await board.evaluate(() => window.desktop.workspace());
        return terminals.some((row) => row.id === "live-shell" && !row.dormant);
      })
      .toBe(true);
    const dialog = await quitDialog(app);
    await dialog.getByRole("button", { name: "Stop all and quit" }).click();
    await expect
      .poll(() => app.evaluate(() => globalThis.restoreFixture.shutdownWaiting))
      .toBe(true);
    await app.evaluate(() => globalThis.restoreFixture.releaseAgent());
    await expect.poll(() => app.evaluate(() => globalThis.restoreFixture.agentPaused)).toBe(true);
    git("worktree", "remove", checkout);
    git("worktree", "add", checkout, "saved-branch");
    await app.evaluate(() => globalThis.restoreFixture.failShutdown());
    await expect.poll(() => app.evaluate(() => globalThis.restoreFixture.completed)).toBe(true);
    assert.deepEqual(await app.evaluate(() => globalThis.restoreFixture.spawns), ["live-shell"]);
    const { terminals } = await board.evaluate(() => window.desktop.workspace());
    assert.equal(terminals.find((row) => row.id === agent)?.exited, true);
  } finally {
    await app.evaluate(() => {
      globalThis.restoreFixture.releaseAgent();
      globalThis.restoreFixture.failShutdown?.();
    });
  }
});
