const { evidencePath } = require("../helpers/evidence.js");
const { launchTrustedParent } = require("./agent-fixture.js");
const { FAKE_GLAB, recordedGitlab } = require("../helpers/glab-cli.js");
const { FAKE_GH } = require("../helpers/forge-cli.js");
const { gitSync: isolatedGit } = require("../helpers/git.js");
const { test } = require("./test-shard.js");
const assert = require("node:assert/strict");
const path = require("node:path");
const { mkdir, mkdtemp, rename, writeFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { deadline, expect } = require("./test-policy.js");
const {
  evaluateSettings,
  openSettingsScreen,
  FAKE_ORCHESTRATED_CLAUDE,
  assertAccessible,
  boardPage,
  confirmationPage,
  approvalPage,
  clickApproval,
  launchApp,
  removeAfterApps,
} = require("./harness.js");

for (const scenario of [
  { showNewChildren: true, review: false },
  { showNewChildren: false, review: false },
  { showNewChildren: true, review: true },
]) {
  const { showNewChildren } = scenario;
  test(scenario.review
    ? "a detached PR review works beside the author and closes with safe cleanup and dirty confirmation"
    : showNewChildren
      ? "an orchestrator adopts an open PR, launches its child without taking focus and closes it after exit"
      : "an orchestrator adopts an open PR with child board placement off", {
    skip: process.platform === "win32" && "The fake agent is a POSIX script",
  }, async (context) => {
    const { chmod, mkdir, symlink, writeFile } = require("node:fs/promises");
    const { existsSync } = require("node:fs");
    const root = await mkdtemp(path.join(tmpdir(), "foom-forge-adopt-"));
    removeAfterApps(context, root);
    const bin = path.join(root, "bin");
    const repo = path.join(root, "app");
    const home = path.join(root, "home");
    for (const directory of [bin, repo, home]) await mkdir(directory);
    await writeFile(path.join(bin, "claude"), FAKE_ORCHESTRATED_CLAUDE);
    await writeFile(
      path.join(bin, "codex"),
      FAKE_ORCHESTRATED_CLAUDE.replace("2.1.296 (Claude Code)", "codex-cli 0.161.0").replace(
        "  --settings <file-or-json>  Load settings",
        "  --no-alt-screen  -c, --config <key=value>  resume",
      ),
    );
    const resolveStarted = path.join(root, "resolve-started");
    const resolveRelease = path.join(root, "resolve-release");
    await writeFile(
      path.join(bin, "gh"),
      FAKE_GH.replace(
        "const fixture = JSON.parse",
        `if (args[0] === "pr" && args[1] === "view" && args[2] === "341") {
  const release = ${JSON.stringify(resolveRelease)};
  const watcher = fs.watch(${JSON.stringify(root)}, finish);
  fs.writeFileSync(${JSON.stringify(resolveStarted)}, "");
  finish();
  function finish() {
    if (fs.existsSync(release)) {
      watcher.close();
      process.stderr.write("Private fixture forge failure: " + release);
      process.exitCode = 2;
    }
  }
  return;
}
const fixture = JSON.parse`,
      ),
    );
    for (const name of ["claude", "codex", "gh"]) await chmod(path.join(bin, name), 0o755);
    await symlink(process.execPath, path.join(bin, "node"));
    const git = (...args) =>
      isolatedGit(["-c", "user.name=Foom", "-c", "user.email=foom@example.com", ...args], {
        cwd: repo,
        encoding: "utf8",
      });
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "init");
    const remote = path.join(root, "remote.git");
    git("clone", "--bare", repo, remote);
    git("--git-dir", remote, "branch", "child-one", "main");
    git("remote", "add", "origin", "https://github.com/fixture/offline.git");
    git("config", `url.${remote}.insteadOf`, "https://github.com/fixture/offline.git");
    git("config", "remote.pushDefault", "elsewhere");
    const forgeState = path.join(root, "forge.json");
    await writeFile(
      forgeState,
      JSON.stringify({
        pr: {
          headRepositoryOwner: { login: "fixture" },
          headRefOid: git("rev-parse", "HEAD").trim(),
        },
        checks: [],
      }),
    );
    const credentials = path.join(root, "credentials.json");
    const { app, page, parent } = await launchTrustedParent(context, {
      repo,
      credentials,
      options: {
        fixture: "agent",
        args: [`--user-data-dir=${path.join(root, "user-data")}`],
        env: {
          HOME: home,
          PATH: [bin, "/usr/local/bin", "/usr/bin", "/bin"].join(path.delimiter),
          TEST_FAKE_CREDENTIALS: credentials,
          TEST_FORGE_STATE: forgeState,
        },
      },
    });
    const request = (method, params = {}, { headers, signal } = {}) =>
      fetch(parent.controlUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${parent.controlToken}`,
          "Content-Type": "application/json",
          ...headers,
        },
        signal,
        body: JSON.stringify({ version: 1, instanceId: parent.instanceId, method, params }),
      });
    const call = async (method, params = {}, options) => {
      const response = await request(method, params, options);
      assert.equal(response.status, 200);
      return (await response.json()).result;
    };
    const ordinaryIdentity = await call("whoami");
    assert.match(ordinaryIdentity.guidance, /The human may make you/);
    assert.doesNotMatch(ordinaryIdentity.guidance, /As orchestrator/);
    const parentId = ordinaryIdentity.terminalId;
    const parentRow = page
      .locator(".session-entry")
      .filter({ has: page.locator(`[data-drag-session="${parentId}"]`) });
    await parentRow
      .locator(":scope > .board-row")
      .getByRole("button", { name: /^Actions for/ })
      .click();
    await page.getByRole("menuitem", { name: "Make orchestrator…" }).click();
    const confirmation = await confirmationPage(app, /^Make .+ the Foom orchestrator\?$/);
    await expect(
      confirmation.getByText(/Close its exited children, discarding their final screens/),
    ).toBeVisible();
    await confirmation.getByRole("button", { name: "Make orchestrator", exact: true }).click();
    await expect.poll(async () => (await call("whoami")).role).toBe("orchestrator");
    const mcpUrl = parent.controlUrl.replace("/control/v1", "/mcp");
    let mcpSession;
    const mcp = async (method, params, notification = false) => {
      const response = await fetch(mcpUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${parent.controlToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(mcpSession ? { "Mcp-Session-Id": mcpSession } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          ...(notification ? {} : { id: 1 }),
          method,
          params,
        }),
      });
      if (method === "initialize") mcpSession = response.headers.get("mcp-session-id");
      assert.equal(response.status, notification ? 202 : 200);
      if (notification) return;
      return (await response.json()).result;
    };
    const initialized = await mcp("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "fixture", version: "1" },
    });
    assert.match(initialized.instructions, /You are this repository's Foom orchestrator/);
    assert.doesNotMatch(initialized.instructions, /Before stopping/);
    assert.match((await call("whoami")).guidance, /As orchestrator/);
    await mcp("notifications/initialized", {}, true);
    const tool = async (name, args) => {
      const result = await mcp("tools/call", { name, arguments: args });
      assert.ok(!result.isError, JSON.stringify(result));
      return JSON.parse(result.content[0].text);
    };
    await page.locator(`[data-drag-session="${parentId}"]`).click();
    const focusedTile = page.locator('.terminal-tile[data-focused="true"]');
    const tileId = await focusedTile.getAttribute("data-tile");
    const input = focusedTile.locator("textarea.xterm-helper-textarea");
    await expect(input).toBeFocused();
    await evaluateSettings(
      page,
      (showNewChildren) =>
        window.desktop.saveSetup({
          showNewChildren: showNewChildren ? "always" : "orchestrator",
          // Child tracking continues while board polling is off. Enable it once
          // after publishing the merge so a second toggle cannot invalidate Close.
          ...(showNewChildren ? { showPullRequests: false } : {}),
        }),
      showNewChildren,
    );
    const tree = await call("create_worktree", { pullRequest: 340, idempotencyKey: "adopt-tree" });
    assert.equal(tree.status, "succeeded");
    if (!showNewChildren) {
      const aborted = new AbortController();
      const optedIn = { headers: { "Foom-Control-Launch-Refusals": "1" } };
      const args = {
        worktreeId: tree.resultId,
        agent: "claude",
        pullRequest: 341,
        idempotencyKey: "lost-launch-reply",
      };
      const lookup = { idempotencyKey: args.idempotencyKey };
      const launch = request("launch", args, { ...optedIn, signal: aborted.signal });
      const disconnected = assert.rejects(launch, { name: "AbortError" });
      try {
        await expect.poll(() => existsSync(resolveStarted)).toBe(true);
        assert.equal((await call("operation_status", lookup, optedIn)).status, "running");
        aborted.abort();
        await disconnected;
      } finally {
        aborted.abort();
        await writeFile(resolveRelease, "");
      }
      await expect
        .poll(async () => (await call("operation_status", lookup, optedIn)).status)
        .toBe("failed");
      const modern = await call("operation_status", lookup, optedIn);
      assert.equal(modern.reason, "pr_binding_unresolved");
      assert.equal(
        modern.detail,
        "Foom could not verify the checkout's binding to the pull request.",
      );
      assert.doesNotMatch(JSON.stringify(modern), /Private fixture|resolve-release/);
      const legacy = await call("operation_status", lookup);
      assert.equal(legacy.reason, "refused");
      assert.equal(legacy.detail, undefined);
      assert.deepEqual(await call("launch", args, optedIn), modern);
      assert.deepEqual(await call("launch", args), legacy);
    }
    const child = await tool("launch", {
      worktreeId: tree.resultId,
      agent: "claude",
      show: false,
      idempotencyKey: "adopt-child",
    });
    assert.equal(child.status, "succeeded");
    assert.equal(child.boardPlacement, showNewChildren ? "board" : "sidebar");
    const childSidebar = page.locator(`[data-drag-session="${child.resultId}"]`);
    await expect(childSidebar).toBeVisible();
    await expect(page.locator('.terminal-tile[data-empty="false"]')).toHaveCount(
      showNewChildren ? 2 : 1,
    );
    if (!showNewChildren) {
      await expect(childSidebar.getByText("Hidden by orchestrator")).toBeVisible();
      await expect(childSidebar).toHaveAttribute("data-state", "needs_input");
      await expect(childSidebar.locator(".board-light")).toBeVisible();
      await expect(childSidebar.locator(".board-reason")).toContainText("Agent asks a question");
      await expect(page.locator(".board-summary")).toContainText("1 need you");
      await expect(page.locator('.terminal-tile[data-empty="false"]')).toHaveCount(1);
      await expect(childSidebar).toHaveAttribute("title", /^Child of /);
      await childSidebar.click();
      await expect(childSidebar.getByText("Hidden by orchestrator")).toHaveCount(0);
      await expect
        .poll(
          async () => (await page.evaluate(() => window.desktop.windows.audio.state())).focusedId,
        )
        .toBe(child.resultId);
      await expect(page.locator('.terminal-tile[data-empty="false"]')).toHaveCount(2);
      await page.locator(`[data-drag-session="${parentId}"]`).click();
    }
    await expect(focusedTile).toHaveAttribute("data-tile", tileId);
    await expect(input).toBeFocused();
    // A single character would exit either fixture if an arrival stole input.
    await page.keyboard.type("x");
    await expect(input).toBeFocused();
    await expect
      .poll(async () => (await call("session_state", { id: child.resultId })).pullRequest?.number)
      .toBe(340);
    const rows = (await page.evaluate(() => window.desktop.workspace())).terminals;
    const childRow = rows.find((row) => row.id === child.resultId);
    assert.equal(childRow.branch, "child-one");
    assert.equal(git("config", "--get", "branch.child-one.pushRemote").trim(), "origin");
    assert.equal(
      isolatedGit(["rev-parse", "--abbrev-ref", "@{upstream}"], {
        cwd: childRow.worktree,
        encoding: "utf8",
      }).trim(),
      "origin/child-one",
    );
    const authorHead = git("rev-parse", "origin/child-one").trim();
    assert.equal(
      isolatedGit(["rev-parse", "HEAD"], { cwd: childRow.worktree, encoding: "utf8" }).trim(),
      authorHead,
    );
    if (scenario.review) {
      await evaluateSettings(page, () =>
        window.desktop.saveSetup({ autoRemoveMergedWorktrees: false }),
      );
      const missing = await mcp("tools/call", {
        name: "review",
        arguments: { pullRequest: 340, idempotencyKey: "no-default-review" },
      });
      assert.equal(missing.isError, true);
      assert.match(missing.content[0].text, /agent_required/u);
      const branches = git("branch", "--format=%(refname)");
      for (const dirty of [false, true]) {
        const suffix = dirty ? "dirty" : "clean";
        if (dirty)
          await evaluateSettings(page, () => window.desktop.saveSetup({ defaultAgent: "codex" }));
        const reviewer = await tool("review", {
          pullRequest: 340,
          ...(dirty ? {} : { agent: "codex" }),
          idempotencyKey: `reviewer-${suffix}`,
        });
        const reviewRow = (await page.evaluate(() => window.desktop.workspace())).terminals.find(
          (row) => row.id === reviewer.resultId,
        );
        assert.ok(reviewRow);
        assert.equal(reviewRow.agent, "codex");
        assert.equal(
          isolatedGit(["rev-parse", "--symbolic-full-name", "HEAD"], {
            cwd: reviewRow.worktree,
            encoding: "utf8",
          }).trim(),
          "HEAD",
        );
        assert.equal(
          isolatedGit(["rev-parse", "HEAD"], { cwd: reviewRow.worktree, encoding: "utf8" }).trim(),
          authorHead,
        );
        if (dirty)
          await writeFile(
            path.join(reviewRow.worktree, "review-notes.txt"),
            "retain these findings",
          );
        await tool("stop", { id: reviewer.resultId, idempotencyKey: `stop-reviewer-${suffix}` });
        await expect
          .poll(async () => (await call("session_state", { id: reviewer.resultId })).state)
          .toBe("exited");
        if (dirty) {
          const pendingClose = tool("close", {
            id: reviewer.resultId,
            idempotencyKey: "decline-review-cleanup",
          });
          const dialog = await approvalPage(app);
          await expect(dialog.getByText("review-notes.txt", { exact: false })).toBeVisible();
          await expect(
            dialog.getByRole("button", {
              name: "Discard 1 file and remove",
              exact: true,
            }),
          ).toBeEnabled();
          await dialog.screenshot({ path: evidencePath("review-worktree-dirty-confirmation.png") });
          const execFile = require("node:util").promisify(require("node:child_process").execFile);
          const { stdout, stderr } = await execFile(
            "foom",
            ["close", reviewer.resultId, "--idempotency-key", "duplicate-review-cleanup", "--json"],
            {
              env: {
                PATH: parent.cliPath,
                FOOM_CONTROL_URL: parent.controlUrl,
                FOOM_CONTROL_TOKEN: parent.controlToken,
                FOOM_CONTROL_INSTANCE: parent.instanceId,
              },
              signal: context.signal,
            },
          );
          assert.equal(stderr, "");
          const duplicate = JSON.parse(stdout).result;
          assert.equal(duplicate.status, "failed");
          assert.equal(duplicate.reason, "error");
          await clickApproval(dialog, dialog.getByRole("button", { name: "Decline", exact: true }));
          const waiting = await pendingClose;
          assert.equal(waiting.status, "pending_confirmation");
          await expect
            .poll(
              async () =>
                (await tool("operation_status", { operationId: waiting.operationId })).status,
            )
            .toBe("declined");
          assert.ok(existsSync(reviewRow.worktree));
          await expect(page.locator(`[data-drag-session="${reviewer.resultId}"]`)).toBeVisible();
          const approvedClose = tool("close", {
            id: reviewer.resultId,
            idempotencyKey: "approve-review-cleanup",
          });
          await expect(
            dialog.getByRole("button", {
              name: "Discard 1 file and remove",
              exact: true,
            }),
          ).toBeVisible();
          await clickApproval(
            dialog,
            dialog.getByRole("button", {
              name: "Discard 1 file and remove",
              exact: true,
            }),
          );
          const approving = await approvedClose;
          assert.equal(approving.status, "pending_confirmation");
          await expect
            .poll(
              async () =>
                (await tool("operation_status", { operationId: approving.operationId })).status,
            )
            .toBe("succeeded");
        } else {
          assert.equal(
            (await tool("close", { id: reviewer.resultId, idempotencyKey: "close-clean-review" }))
              .status,
            "succeeded",
          );
        }
        assert.equal(existsSync(reviewRow.worktree), false);
        await expect(page.locator(`[data-drag-session="${reviewer.resultId}"]`)).toHaveCount(0);
        assert.equal(git("branch", "--format=%(refname)"), branches);
        assert.ok(existsSync(childRow.worktree));
        assert.equal(
          (await call("session_state", { id: child.resultId })).state === "exited",
          false,
        );
      }
      assert.equal(git("rev-parse", "origin/child-one").trim(), authorHead);
      await page.locator(`[data-drag-session="${parentId}"]`).click();
    }
    const closed = await tool("stop", { id: child.resultId, idempotencyKey: "stop-child" });
    assert.equal(closed.status, "succeeded");
    await expect
      .poll(async () => (await call("session_state", { id: child.resultId })).state)
      .toBe("exited");
    if (scenario.review) {
      const inventory = git("worktree", "list", "--porcelain");
      const reviewer = await tool("review", {
        pullRequest: 340,
        authorId: child.resultId,
        agent: "codex",
        idempotencyKey: "shared-review",
      });
      const sharedRow = (await page.evaluate(() => window.desktop.workspace())).terminals.find(
        (row) => row.id === reviewer.resultId,
      );
      assert.equal(sharedRow.worktree, childRow.worktree);
      assert.equal(git("worktree", "list", "--porcelain"), inventory);
      const duplicate = await mcp("tools/call", {
        name: "review",
        arguments: {
          pullRequest: 340,
          authorId: child.resultId,
          agent: "codex",
          idempotencyKey: "second-shared-review",
        },
      });
      assert.equal(duplicate.isError, true);
      assert.match(duplicate.content[0].text, /conflict/);
      await tool("stop", { id: reviewer.resultId, idempotencyKey: "stop-shared-review" });
      await expect
        .poll(async () => (await call("session_state", { id: reviewer.resultId })).state)
        .toBe("exited");
      const driftPath = path.join(childRow.worktree, "review-drift.txt");
      await writeFile(driftPath, "retain this drift");
      const changed = await mcp("tools/call", {
        name: "close",
        arguments: {
          id: reviewer.resultId,
          idempotencyKey: "close-shared-drift",
        },
      });
      assert.equal(changed.isError, true);
      assert.match(changed.content[0].text, /review_worktree_changed/);
      assert.ok(existsSync(driftPath));
      await expect(page.locator(`[data-drag-session="${reviewer.resultId}"]`)).toBeVisible();
      await rm(driftPath);
      assert.equal(
        (await tool("close", { id: reviewer.resultId, idempotencyKey: "close-shared-clean" }))
          .status,
        "succeeded",
      );
      assert.ok(existsSync(childRow.worktree));
      assert.equal(git("worktree", "list", "--porcelain"), inventory);
      await expect(page.locator(`[data-drag-session="${reviewer.resultId}"]`)).toHaveCount(0);
    }
    let close;
    if (showNewChildren) {
      await writeFile(
        `${forgeState}.next`,
        JSON.stringify({ pr: { state: "MERGED", headRefOid: authorHead }, checks: [] }),
      );
      await rename(`${forgeState}.next`, forgeState);
      await evaluateSettings(page, () => window.desktop.saveSetup({ showPullRequests: true }));
      await expect
        .poll(
          async () =>
            (await page.evaluate(() => window.desktop.workspace())).terminals.some(
              (row) => row.id === child.resultId,
            ),
          { timeout: deadline(60000) },
        )
        .toBe(false)
        .catch(async (error) => {
          context.diagnostic(JSON.stringify(await call("session_state", { id: child.resultId })));
          throw error;
        });
    } else {
      close = await tool("close", { id: child.resultId, idempotencyKey: "close-child" });
      assert.equal(close.status, "succeeded");
    }
    await expect(page.locator(`[data-drag-session="${child.resultId}"]`)).toHaveCount(0);
    await expect(page.locator('.terminal-tile[data-empty="false"]')).toHaveCount(1);
    await expect(input).toBeFocused();
    assert.ok(existsSync(childRow.worktree));
    assert.match(git("branch", "--list", "child-one"), /child-one/);
    if (close)
      assert.equal(
        (await tool("close", { id: child.resultId, idempotencyKey: "close-child" })).operationId,
        close.operationId,
      );
  });
}

test("an orchestrator wait_for wakes on a child PR required-check conclusion", {
  skip: process.platform === "win32" && "The fake agent is a POSIX script",
}, async (context) => {
  const { chmod, mkdir, symlink, writeFile } = require("node:fs/promises");
  const root = await mkdtemp(path.join(tmpdir(), "foom-forge-wait-"));
  removeAfterApps(context, root);
  const bin = path.join(root, "bin");
  const repo = path.join(root, "app");
  const home = path.join(root, "home");
  for (const directory of [bin, repo, home]) await mkdir(directory);
  await writeFile(path.join(bin, "claude"), FAKE_ORCHESTRATED_CLAUDE);
  await writeFile(path.join(bin, "gh"), FAKE_GH);
  for (const name of ["claude", "gh"]) await chmod(path.join(bin, name), 0o755);
  await symlink(process.execPath, path.join(bin, "node"));
  const git = (...args) =>
    isolatedGit(["-c", "user.name=Foom", "-c", "user.email=foom@example.com", ...args], {
      cwd: repo,
    });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  git("remote", "add", "origin", "https://github.com/fixture/offline.git");
  const forgeState = path.join(root, "forge.json");
  const completed = (name) => ({
    __typename: "CheckRun",
    name,
    isRequired: true,
    status: "COMPLETED",
    conclusion: "SUCCESS",
  });
  const foomRequiredCheckPolicy = {
    refUpdateRule: null,
    branchProtectionRule: {
      requiresStatusChecks: true,
      requiredStatusChecks: [
        { context: "build", app: null },
        { context: "verify", app: { databaseId: 42, slug: "fixture-ci" } },
      ],
    },
    rules: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          type: "REQUIRED_STATUS_CHECKS",
          parameters: {
            requiredStatusChecks: [
              { context: "verify", integrationId: 43 },
              { context: "publish", integrationId: 97978 },
            ],
          },
        },
      ],
    },
  };
  const publishChecks = (verified) =>
    writeFile(
      forgeState,
      JSON.stringify({
        pr: { foomRequiredCheckPolicy },
        apps: { "ruleset-ci": { id: 43, slug: "ruleset-ci" } },
        contexts: [
          completed("build"),
          {
            __typename: "StatusContext",
            context: "publish",
            isRequired: true,
            state: "SUCCESS",
            creator: { __typename: "Bot", login: "publish-ci[bot]" },
          },
          {
            __typename: "StatusContext",
            context: "optional",
            isRequired: false,
            state: "EXPECTED",
          },
          {
            __typename: "StatusContext",
            context: "verify",
            isRequired: true,
            state: "SUCCESS",
            creator: { __typename: "Bot", login: "fixture-ci[bot]" },
          },
          ...(verified
            ? [
                {
                  __typename: "StatusContext",
                  context: "verify",
                  isRequired: true,
                  state: "SUCCESS",
                  creator: { __typename: "Bot", login: "ruleset-ci[bot]" },
                },
              ]
            : []),
        ],
      }),
    );
  await publishChecks(false);
  const credentials = path.join(root, "credentials.json");
  const { app, page, parent } = await launchTrustedParent(context, {
    repo,
    credentials,
    options: {
      fixture: "agent",
      args: [`--user-data-dir=${path.join(root, "user-data")}`],
      env: {
        HOME: home,
        PATH: bin,
        TEST_FAKE_CREDENTIALS: credentials,
        TEST_FORGE_STATE: forgeState,
      },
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
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
  const parentId = (await call("whoami")).terminalId;
  const parentRow = page
    .locator(".session-entry")
    .filter({ has: page.locator(`[data-drag-session="${parentId}"]`) });
  await parentRow
    .locator(":scope > .board-row")
    .getByRole("button", { name: /^Actions for/ })
    .click();
  await page.getByRole("menuitem", { name: "Make orchestrator…" }).click();
  const confirmation = await confirmationPage(app, /^Make .+ the Foom orchestrator\?$/);
  await confirmation.getByRole("button", { name: "Make orchestrator", exact: true }).click();
  await expect.poll(async () => (await call("whoami")).role).toBe("orchestrator");
  const tree = await call("create_worktree", { branch: "child-one", idempotencyKey: "forge-tree" });
  const child = await call("launch", {
    worktreeId: tree.resultId,
    agent: "claude",
    idempotencyKey: "forge-child",
  });
  const childId = child.resultId;
  await expect
    .poll(async () => (await call("session_state", { id: childId })).attentionKind)
    .toBe("question");
  await expect
    .poll(async () => (await call("session_state", { id: childId })).pullRequest?.requiredChecks)
    .toBe("pending");
  const before = await call("session_state", { id: childId });
  let cursor = before.revision;
  let changed;
  await publishChecks(true);
  // Settled verdict revisions may precede the forge sample. Advance only the
  // Foom API cursor; the orchestrator makes no forge calls or terminal writes.
  await expect
    .poll(
      async () => {
        const result = await call("wait_for", {
          ids: [childId],
          after: { [childId]: cursor },
          timeoutMs: 30000,
        });
        assert.equal(result.sessions[0].state, before.state);
        cursor = result.sessions[0].revision;
        if (result.sessions[0].pullRequest?.requiredChecks !== "success") return false;
        changed = result;
        return true;
      },
      { timeout: deadline(60000), intervals: [0] },
    )
    .toBe(true);
  assert.equal(changed.timedOut, false);
  assert.deepEqual(changed.changed, [childId]);
  assert.deepEqual(changed.sessions[0].pullRequest, {
    number: 340,
    headSha: "a".repeat(40),
    state: "OPEN",
    requiredChecks: "success",
    checksMeaning: "required",
    title: "Fixture pull request",
    url: "https://github.com/fixture/offline/pull/340",
  });
  assert.deepEqual(
    (await call("sessions")).sessions.find((row) => row.id === childId).pullRequest,
    changed.sessions[0].pullRequest,
  );
});

test("board pull requests show running failed and passed checks through fixture gh", {
  skip: process.platform === "win32" && "The fixture gh is a POSIX script",
}, async (context) => {
  const { chmod, symlink } = require("node:fs/promises");
  const root = await mkdtemp(path.join(tmpdir(), "foom-board-forge-"));
  removeAfterApps(context, root);
  const bin = path.join(root, "bin");
  const repo = path.join(root, "app");
  const home = path.join(root, "home");
  for (const directory of [bin, repo, home]) await mkdir(directory);
  await writeFile(path.join(bin, "gh"), FAKE_GH);
  await chmod(path.join(bin, "gh"), 0o755);
  await symlink(process.execPath, path.join(bin, "node"));
  const git = (...args) =>
    isolatedGit(["-c", "user.name=Foom", "-c", "user.email=foom@example.com", ...args], {
      cwd: repo,
    });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  git("remote", "add", "origin", "https://github.com/fixture/offline.git");
  const state = path.join(root, "forge.json");
  await writeFile(state, JSON.stringify({ checks: [{ bucket: "pending" }] }));
  const app = await launchApp(context, {
    fixture: "running-shell",
    args: [`--user-data-dir=${path.join(root, "profile")}`],
    env: { HOME: home, PATH: bin, TEST_FORGE_STATE: state },
  });
  const page = await boardPage(app);
  await app.evaluate(({ dialog, shell, Notification }, directory) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] });
    globalThis.forgeOpened = [];
    globalThis.forgeNotices = [];
    shell.openExternal = async (url) => {
      globalThis.forgeOpened.push(url);
    };
    Notification.isSupported = () => true;
    Notification.prototype.show = function () {
      globalThis.forgeNotices.push({ title: this.title, body: this.body });
      globalThis.lastForgeNotice = this;
    };
  }, repo);
  const repository = await page.evaluate(async () => (await window.desktop.addRepository()).path);
  await page.evaluate(async (repository) => {
    await window.desktop.createWorktree(repository, "child-one");
  }, repository);
  await evaluateSettings(page, () => window.desktop.saveSetup({ showPullRequests: true }));
  await page.getByRole("button", { name: "Expand app", exact: true }).click();
  const mark = page.getByRole("button", { name: "Pull request #340 · running", exact: true });
  await expect(mark).toBeVisible();
  await expect(mark).toHaveAttribute("title", "Pull request #340 · running · Fixture pull request");
  await mark.click();
  await expect
    .poll(() => app.evaluate(() => globalThis.forgeOpened))
    .toEqual(["https://github.com/fixture/offline/pull/340"]);
  const transition = async (fixture) => {
    await evaluateSettings(page, () => window.desktop.saveSetup({ showPullRequests: false }));
    await expect(page.locator(".pull-request")).toHaveCount(0);
    await writeFile(state, JSON.stringify(fixture));
    await evaluateSettings(page, () => window.desktop.saveSetup({ showPullRequests: true }));
  };
  const base = "b".repeat(40);
  await transition({
    checks: [{ bucket: "pass" }],
    pr: {
      foomRequiredCheckPolicy: {
        target: { oid: base },
        refUpdateRule: null,
        branchProtectionRule: {
          requiresStatusChecks: true,
          requiredStatusChecks: [{ context: "fixture-check-0", app: null }],
        },
        rules: { pageInfo: { hasNextPage: false }, nodes: [] },
      },
      foomTestMergeCommit: {
        oid: "c".repeat(40),
        parents: { totalCount: 2, nodes: [{ oid: base }, { oid: "a".repeat(40) }] },
        statusCheckRollup: {
          contexts: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                __typename: "CheckRun",
                isRequired: true,
                name: "fixture-check-0",
                status: "COMPLETED",
                conclusion: "FAILURE",
              },
            ],
          },
        },
      },
    },
  });
  await expect(
    page.getByRole("button", { name: "Pull request #340 · failed", exact: true }),
  ).toBeVisible();
  await expect
    .poll(() => app.evaluate(() => globalThis.forgeNotices))
    .toEqual([{ title: "Pull request #340", body: "1 checks failed" }]);
  await app.evaluate(() => globalThis.lastForgeNotice.emit("click"));
  await expect(page.locator(".worktree-row .tree-name:focus")).toContainText("child-one");
  const contexts = Array.from({ length: 53 }, (_, index) => ({
    __typename: "StatusContext",
    context: `check-${index}`,
    isRequired: true,
    state: "SUCCESS",
  }));
  await transition({
    contexts,
    pr: {
      foomRequiredCheckPolicy: {
        refUpdateRule: { requiredStatusCheckContexts: contexts.map((check) => check.context) },
        branchProtectionRule: null,
        rules: { pageInfo: { hasNextPage: false }, nodes: [{ type: "WORKFLOWS" }] },
      },
    },
  });
  await expect(
    page.getByRole("button", { name: "Pull request #340 · passed", exact: true }),
  ).toBeVisible();
  await page
    .locator(".worktree-row")
    .filter({ hasText: "child-one" })
    .getByRole("button", { name: /^Actions for/ })
    .click();
  await expect(page.getByText("#340 · Fixture pull request", { exact: true })).toBeVisible();
  await expect(page.getByText("53 passed · 0 failed · 0 running", { exact: true })).toBeVisible();
  await expect(page.getByText("Required checks", { exact: true })).toBeVisible();
  await expect(page.getByText("success", { exact: true })).toBeVisible();
  if (process.env.FOOM_FORGE_SCREENSHOTS) {
    const directory = evidencePath("forge_screenshots");
    await mkdir(directory, { recursive: true });
    for (const variant of ["light", "dark"]) {
      await evaluateSettings(
        page,
        (variant) => window.desktop.saveSetup({ interfaceTheme: `eclipse-${variant}` }),
        variant,
      );
      await expect(page.locator("html")).toHaveCSS("color-scheme", variant);
      await page.screenshot({ path: evidencePath(path.join(directory, `${variant}.png`)) });
    }
  }
  await assertAccessible(page);
});

for (const forge of [
  {
    name: "GitHub",
    executable: "gh",
    host: "github.com",
    apiHost: "api.github.com",
    endpoint: "/graphql",
    settings: "githubTransports",
  },
  {
    name: "GitLab",
    executable: "glab",
    host: "gitlab.fixture.example",
    apiHost: "gitlab.fixture.example",
    endpoint: "/api/graphql",
    settings: "gitlabTransports",
  },
]) {
  test(`native ${forge.name} polling publishes board status without exposing the ${forge.name === "GitLab" ? "stored" : "borrowed"} token`, {
    skip: process.platform === "win32" && "The fixture forge CLI is a POSIX script",
  }, async (context) => {
    const { chmod, readFile, symlink } = require("node:fs/promises");
    const { createServer } = require("node:https");
    const { once } = require("node:events");
    const root = await mkdtemp(path.join(tmpdir(), "foom-native-forge-"));
    removeAfterApps(context, root);
    const repo = path.join(root, "repo");
    const bin = path.join(root, "bin");
    const home = path.join(root, "home");
    const profile = path.join(root, "profile");
    const [cert, key] = await Promise.all(
      ["cert.pem", "key.pem"].map((name) =>
        readFile(path.join(__dirname, "../fixtures/vendor-installer", name), "utf8"),
      ),
    );
    for (const directory of [repo, bin, home, profile]) await mkdir(directory);
    await writeFile(
      path.join(profile, "settings.json"),
      JSON.stringify({
        version: 1,
        settings: { setupComplete: true, checkForUpdates: false, showPullRequests: false },
      }),
    );
    const gitlab = forge.executable === "glab";
    const project = gitlab ? "fixture/group/native" : "fixture/native";
    const remote = `https://${forge.host}/${project}.git`;
    const token = "fixture_" + "x".repeat(30);
    const calls = path.join(root, "token-calls");
    await writeFile(calls, "");
    await writeFile(
      path.join(bin, forge.executable),
      `#!/bin/sh
case "$*" in
  "auth token --hostname ${forge.host}")
    printf '%s\n' auth >> "$TEST_NATIVE_FORGE_CALLS"
    printf '%s%s\n' 'fixture_' '${"x".repeat(30)}'
    ;;
  "auth status --hostname "*)
    printf '%s\n' status >> "$TEST_NATIVE_FORGE_CALLS"
    [ "$4" = '${forge.host}' ]
    ;;
  *)
    printf '%s\n' unexpected >> "$TEST_NATIVE_FORGE_CALLS"
    exit 8
    ;;
esac
`,
    );
    await chmod(path.join(bin, forge.executable), 0o755);
    await symlink(process.execPath, path.join(bin, "node"));
    const git = (...args) =>
      isolatedGit(["-c", "user.name=Foom", "-c", "user.email=foom@example.com", ...args], {
        cwd: repo,
      });
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "init");
    const gitRemote = path.join(root, "offline.git");
    git("clone", "-q", "--bare", repo, gitRemote);
    git("config", `url.${gitRemote}.insteadOf`, remote);
    git("remote", "add", "origin", remote);
    const head = String(git("rev-parse", "HEAD")).trim();
    let authorized = 0;
    const server = createServer({ cert, key }, async (req, res) => {
      if (gitlab && req.method === "GET" && req.url === "/api/v4/personal_access_tokens/self") {
        if (req.headers.authorization === `Bearer ${token}`)
          res.end(JSON.stringify({ scopes: ["read_api"], active: true, revoked: false }));
        else res.writeHead(401).end();
        return;
      }
      if (
        req.url !== forge.endpoint ||
        req.method !== "POST" ||
        req.headers.authorization !== `Bearer ${token}`
      ) {
        res.writeHead(401).end();
        return;
      }
      authorized++;
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { query, variables } = JSON.parse(Buffer.concat(chunks).toString());
      if (gitlab) {
        const id = "gid://gitlab/Project/12";
        const row = {
          iid: "7",
          title: "Native fixture merge request",
          diffHeadSha: head,
          sourceBranch: "native-topic",
          state: "opened",
          mergeable: true,
          sourceProject: { id, fullPath: project },
          targetProject: { id, fullPath: project },
          headPipeline: { sha: head, status: "SUCCESS" },
        };
        const result = { id, repository: { rootRef: "main" } };
        for (const [, index, field] of query.matchAll(/p(\d+): (mergeRequests?)[(]/g)) {
          result[`p${index}`] =
            field === "mergeRequest"
              ? row
              : {
                  pageInfo: { hasNextPage: false },
                  nodes: variables[`b${index}`] === "native-topic" ? [row] : [],
                };
        }
        res.end(JSON.stringify({ data: { project: result } }));
        return;
      }
      const row = {
        number: 7,
        title: "Native fixture pull request",
        headRefOid: head,
        headRefName: "native-topic",
        state: "OPEN",
        isCrossRepository: false,
        headRepository: { nameWithOwner: "fixture/native" },
        mergeable: "MERGEABLE",
        foomTestMergeCommit: null,
        foomRequiredCheckPolicy: { branchProtectionRule: null, refUpdateRule: null },
        commits: { nodes: [{ commit: { oid: head, statusCheckRollup: null } }] },
      };
      const repository = { defaultBranchRef: { name: "main" } };
      for (const [, index, field] of query.matchAll(/p(\d+): (pullRequests?)[(]/g)) {
        repository[`p${index}`] =
          field === "pullRequest"
            ? row
            : {
                pageInfo: { hasNextPage: false },
                nodes: variables[`b${index}`] === "native-topic" ? [row] : [],
              };
      }
      res.end(JSON.stringify({ data: { repository } }));
    });
    context.after(() => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    const app = await launchApp(context, {
      fixture: "running-shell",
      args: [`--user-data-dir=${profile}`],
      env: {
        HOME: home,
        PATH: bin,
        TEST_NATIVE_FORGE_CALLS: calls,
        FOOM_DEBUG_SPAWNS: "1",
      },
    });
    const consoleOutput = [];
    for (const stream of [app.process().stdout, app.process().stderr]) {
      stream.on("data", (chunk) => {
        consoleOutput.push(String(chunk));
      });
    }
    const page = await boardPage(app);
    await app.evaluate(
      ({ dialog, safeStorage }, { repo, port, cert, apiHost, gitlab }) => {
        if (gitlab) {
          safeStorage.isEncryptionAvailable = () => false;
          safeStorage.getSelectedStorageBackend = () => "gnome_libsecret";
          safeStorage.encryptString = (text) => Buffer.from([...text].reverse().join(""));
          safeStorage.decryptString = (bytes) => [...bytes.toString()].reverse().join("");
        }
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [repo] });
        const https = process.getBuiltinModule("node:https");
        const tls = process.getBuiltinModule("node:tls");
        const connection = https.Agent.prototype.createConnection;
        https.Agent.prototype.createConnection = function (options, done) {
          if (options.host !== apiHost) return connection.call(this, options, done);
          return tls.connect({ ...options, host: "127.0.0.1", port, servername: "", ca: cert });
        };
      },
      { repo, port: server.address().port, cert, apiHost: forge.apiHost, gitlab },
    );
    const repository = await page.evaluate(async () => (await window.desktop.addRepository()).path);
    await page.evaluate(async (repository) => {
      await window.desktop.createWorktree(repository, "native-topic");
    }, repository);
    await evaluateSettings(
      page,
      ({ host, settings, executable }) =>
        window.desktop.saveSetup({
          [settings]: { [host]: "native" },
          ...(executable === "glab" ? { forgeHosts: { [host]: "gitlab" } } : {}),
          showPullRequests: executable !== "glab",
        }),
      forge,
    );
    if (gitlab) {
      const settingsPage = await openSettingsScreen(page);
      await settingsPage.getByRole("button", { name: "Forges", exact: true }).click();
      await settingsPage.getByRole("button", { name: "Add token", exact: true }).click();
      const rendererConsole = [];
      settingsPage.on("console", (message) => rendererConsole.push(message.text()));
      const input = settingsPage.getByLabel(`GitLab read_api token for ${forge.host}`);
      await expect(input).toHaveAttribute("autocomplete", "off");
      await expect(input).toHaveAttribute("spellcheck", "false");
      const submittedField = await input.elementHandle();
      await input.fill(token);
      await settingsPage.getByRole("button", { name: "Save token", exact: true }).click();
      await expect(
        settingsPage.getByRole("status").getByText("Secure token storage unavailable"),
      ).toBeVisible();
      await expect(input).toHaveValue("");
      assert.deepEqual(
        await submittedField.evaluate((element) => ({
          attached: element.isConnected,
          value: element.value,
        })),
        { attached: false, value: "" },
      );
      await submittedField.dispose();
      const exposure = await input.evaluate((element, secret) => {
        const key = Object.keys(element).find((name) => name.startsWith("__reactFiber$"));
        const scanned = new WeakSet();
        const contains = (value, depth = 4) => {
          if (typeof value === "string") return value.includes(secret);
          if (!value || typeof value !== "object" || depth === 0 || scanned.has(value))
            return false;
          scanned.add(value);
          return Object.values(value).some((entry) => contains(entry, depth - 1));
        };
        let retained = false;
        for (let fiber = element[key]; fiber; fiber = fiber.return) {
          for (
            let hook = fiber.memoizedState, index = 0;
            hook && index < 32;
            hook = hook.next, index++
          ) {
            retained ||= contains(hook.memoizedState);
          }
        }
        return {
          observed: Boolean(key),
          retained:
            retained ||
            [
              element.value,
              document.body.textContent,
              JSON.stringify(localStorage),
              JSON.stringify(sessionStorage),
            ].some((value) => value?.includes(secret)),
        };
      }, token);
      assert.deepEqual(exposure, { observed: true, retained: false });
      const reply = await settingsPage.evaluate(
        ({ host, token }) => window.desktop.saveGitLabToken(host, token),
        { host: forge.host, token },
      );
      assert.equal(reply, "storage-unavailable");
      await app.evaluate(({ safeStorage }) => {
        safeStorage.isEncryptionAvailable = () => true;
      });
      await input.fill(token);
      await settingsPage.getByRole("button", { name: "Save token", exact: true }).click();
      await expect(
        settingsPage.getByRole("button", { name: "Replace token", exact: true }),
      ).toBeVisible();
      assert.deepEqual(
        await settingsPage.evaluate((host) => window.desktop.gitLabTokenState(host), forge.host),
        {
          present: true,
          rejected: false,
        },
      );
      await expect(input).toHaveCount(0);
      assert.equal(rendererConsole.join("").includes(token), false);
      assert.equal(await page.evaluate(() => typeof window.desktop.gitLabTokenState), "undefined");
      assert.equal(
        (await readFile(path.join(profile, "gitlab", "tokens.json"), "utf8")).includes(token),
        false,
      );
      await settingsPage.evaluate(() => window.desktop.saveSetup({ showPullRequests: true }));
    }
    await page.getByRole("button", { name: "Expand repo", exact: true }).click();
    const mark = page.getByRole("button", {
      name: gitlab ? "Merge request !7 · passed" : /^Pull request #7/u,
    });
    await expect(mark).toBeVisible();
    await expect(mark).toHaveAttribute(
      "title",
      gitlab ? /Native fixture merge request/u : /Native fixture pull request/u,
    );
    await expect.poll(() => authorized).toBeGreaterThanOrEqual(2);
    const cliCalls = (await readFile(calls, "utf8")).trim().split("\n").filter(Boolean);
    const authCalls = cliCalls.filter((call) => call !== "status");
    assert.deepEqual(authCalls, gitlab ? [] : ["auth"]);
    const ipc = await page.evaluate(async () => [
      await window.desktop.sidebarInventory(),
      await window.desktop.workspace(),
      await window.desktop.setupState(),
    ]);
    const diagnostics = await app.evaluate(
      (_, file) => process.getBuiltinModule("node:module").createRequire(file)(file).spawnCounts(),
      path.resolve("build/main/process-spawns.js"),
    );
    assert.equal(diagnostics.forge ?? 0, cliCalls.length);
    assert.equal(JSON.stringify(ipc).includes(token), false);
    assert.equal(JSON.stringify(diagnostics).includes(token), false);
    assert.equal(consoleOutput.join("").includes(token), false);
    if (gitlab) {
      const settingsPage = await openSettingsScreen(page);
      await settingsPage.getByRole("button", { name: "Forges", exact: true }).click();
      const hostRow = settingsPage.locator(".preflight-poll li").filter({ hasText: forge.host });
      await expect(hostRow.getByText("Ready", { exact: true })).toBeVisible();
      await settingsPage.getByRole("button", { name: "Remove token", exact: true }).click();
      await expect(
        settingsPage.getByRole("button", { name: "Add token", exact: true }),
      ).toBeVisible();
      await expect(hostRow).toContainText("Add a GitLab token");
    }
  });
}

test("board merge requests show pipeline marks and failure notifications through recorded glab", {
  skip: process.platform === "win32" && "The fixture glab is a POSIX script",
}, async (context) => {
  const { chmod, symlink } = require("node:fs/promises");
  const root = await mkdtemp(path.join(tmpdir(), "foom-board-forge-"));
  removeAfterApps(context, root);
  const bin = path.join(root, "bin");
  const repo = path.join(root, "app");
  const home = path.join(root, "home");
  for (const directory of [bin, repo, home]) await mkdir(directory);
  await writeFile(path.join(bin, "glab"), FAKE_GLAB);
  await chmod(path.join(bin, "glab"), 0o755);
  await symlink(process.execPath, path.join(bin, "node"));
  const git = (...args) =>
    isolatedGit(["-c", "user.name=Foom", "-c", "user.email=foom@example.com", ...args], {
      cwd: repo,
    });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  git("remote", "add", "origin", "https://gitlab.com/scott-test-projects/foom-forge-fixtures.git");
  const state = path.join(root, "forge.json");
  await writeFile(state, JSON.stringify({ ...recordedGitlab(), pipelineStatus: "RUNNING" }));
  const app = await launchApp(context, {
    fixture: "running-shell",
    args: [`--user-data-dir=${path.join(root, "profile")}`],
    env: { HOME: home, PATH: bin, TEST_FORGE_STATE: state },
  });
  const page = await boardPage(app);
  await app.evaluate(({ dialog, shell, Notification }, directory) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] });
    globalThis.forgeOpened = [];
    globalThis.forgeNotices = [];
    shell.openExternal = async (url) => {
      globalThis.forgeOpened.push(url);
    };
    Notification.isSupported = () => true;
    Notification.prototype.show = function () {
      globalThis.forgeNotices.push({ title: this.title, body: this.body });
      globalThis.lastForgeNotice = this;
    };
  }, repo);
  const repository = await page.evaluate(async () => (await window.desktop.addRepository()).path);
  await page.evaluate(async (repository) => {
    await window.desktop.createWorktree(repository, "evidence-522/success");
  }, repository);
  await evaluateSettings(page, () =>
    window.desktop.saveSetup({
      gitlabTransports: { "gitlab.com": "cli" },
      showPullRequests: true,
    }),
  );
  await page.getByRole("button", { name: "Expand app", exact: true }).click();
  const mark = page.getByRole("button", { name: "Merge request !2 · running", exact: true });
  await expect(mark).toBeVisible();
  await expect(mark).toHaveAttribute("title", "Merge request !2 · running · Evidence 522: success");
  await mark.click();
  await expect
    .poll(() => app.evaluate(() => globalThis.forgeOpened))
    .toEqual(["https://gitlab.com/scott-test-projects/foom-forge-fixtures/-/merge_requests/2"]);
  const transition = async (pipelineStatus) => {
    await evaluateSettings(page, () => window.desktop.saveSetup({ showPullRequests: false }));
    await expect(page.locator(".pull-request")).toHaveCount(0);
    await writeFile(state, JSON.stringify({ ...recordedGitlab(), pipelineStatus }));
    await evaluateSettings(page, () => window.desktop.saveSetup({ showPullRequests: true }));
  };
  await transition("FAILED");
  await expect(
    page.getByRole("button", { name: "Merge request !2 · failed", exact: true }),
  ).toBeVisible();
  await expect
    .poll(() => app.evaluate(() => globalThis.forgeNotices))
    .toEqual([{ title: "Merge request !2", body: "1 checks failed" }]);
  await app.evaluate(() => globalThis.lastForgeNotice.emit("click"));
  await expect(page.locator(".worktree-row .tree-name:focus")).toContainText(
    "evidence-522/success",
  );
  await transition("SUCCESS");
  await expect(
    page.getByRole("button", { name: "Merge request !2 · passed", exact: true }),
  ).toBeVisible();
  await page
    .locator(".worktree-row")
    .filter({ hasText: "evidence-522/success" })
    .getByRole("button", { name: /^Actions for/ })
    .click();
  await expect(page.getByText("!2 · Evidence 522: success", { exact: true })).toBeVisible();
  await expect(page.getByText("1 passed · 0 failed · 0 running", { exact: true })).toBeVisible();
  await expect(page.getByText("Head pipeline", { exact: true })).toBeVisible();
  await expect(page.getByText("success", { exact: true })).toBeVisible();
  if (process.env.FOOM_FORGE_SCREENSHOTS) {
    const directory = evidencePath("forge_screenshots");
    await mkdir(directory, { recursive: true });
    for (const variant of ["light", "dark"]) {
      await evaluateSettings(
        page,
        (variant) => window.desktop.saveSetup({ interfaceTheme: `eclipse-${variant}` }),
        variant,
      );
      await expect(page.locator("html")).toHaveCSS("color-scheme", variant);
      await page.locator(".sidebar-panel").evaluate(async (panel) => {
        await Promise.all(
          panel.getAnimations({ subtree: true }).map((animation) => animation.finished),
        );
      });
      await expect(page.locator(".sidebar-panel")).toHaveCSS("opacity", "1");
      await page.screenshot({ path: evidencePath(path.join(directory, `gitlab-${variant}.png`)) });
    }
  }
  await assertAccessible(page);
});
