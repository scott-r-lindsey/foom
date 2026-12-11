const { sizeTileBoard } = require("./tile-fixture.js");
const { evidencePath } = require("../helpers/evidence.js");
const { FAKE_GH } = require("../helpers/forge-cli.js");
const { gitSync: isolatedGit } = require("../helpers/git.js");
const assert = require("node:assert/strict");
const path = require("node:path");
const { mkdtemp, rename } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { waitForFixtureRecord } = require("./fixture-records.js");
const {
  movePreviewTile,
  pollPreviewContents,
  previewContents,
  previewViewState,
} = require("./preview-fixture.js");
const { deadline, expect } = require("./test-policy.js");
const {
  evaluateSettings,
  FAKE_ORCHESTRATED_CLAUDE,
  approvalPage,
  assertAccessible,
  boardPage,
  captureConfirmationDesktop,
  clickApproval,
  confirmationPage,
  launchApp,
  openSettingsScreen,
  closeSettingsScreen,
  removeAfterApps,
} = require("./harness.js");

// Each scenario owns its app/profile and cleanup; no state crosses test boundaries.
async function runOrchestratorScenario(context, cliOnly, phase) {
  const { chmod, mkdir, readdir, readFile, symlink, writeFile } = require("node:fs/promises");
  const { existsSync } = require("node:fs");
  // Match macOS's longer temporary paths and smaller content viewport in the
  // packaged cleanup case, including on Linux, so removal disclosures wrap.
  const compactCleanup = cliOnly && phase === "cleanup";
  const captureGrant =
    phase === "grant-dialog" &&
    process.platform === "linux" &&
    process.env.FOOM_CONFIRMATION_SCREENSHOTS === "1";
  const root = await mkdtemp(
    path.join(
      tmpdir(),
      compactCleanup
        ? "foom-orchestrator-long-temporary-prefix-for-wrapped-removal-disclosures-"
        : "foom-orchestrator-",
    ),
  );
  removeAfterApps(context, root);
  const bin = path.join(root, "bin");
  const repo = path.join(
    root,
    captureGrant ? "cross-border-payments-reconciliation-platform" : "app",
  );
  const home = path.join(root, "home");
  await mkdir(bin);
  await mkdir(repo);
  await mkdir(home);
  const wakeFixture = FAKE_ORCHESTRATED_CLAUDE.replace(
    "let childTurns = 0;",
    `let childTurns = 0;
let wakeMode = "idle";
let wakes = 0;
let cancels = 0;
let permissionOpen = false;
let raceArmed = false;
const renderWake = () => process.stdout.write("\\x1b[2J\\x1b[H────\\r\\n❯");
const hookReady = () => {
  const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
  const command = settings.hooks.Stop[0].hooks[0].command;
  const hook = require("node:child_process").spawn("/bin/sh", ["-c", command], { stdio: ["pipe", "ignore", "ignore"] });
  hook.stdin.end(JSON.stringify({ session_id: "wake-fixture", hook_event_name: "Stop" }));
  hook.on("exit", () => record("wake-ready", JSON.stringify({ mode: wakeMode })));
};`,
  ).replace(
    '  if (key.toString() === "q") process.exit(0);',
    `  if (key.toString() === "q") process.exit(0);
  if (!isChild) {
    const text = key.toString();
    if (["I", "P", "R", "L"].includes(text)) {
      wakeMode = text === "P" ? "permission" : text === "R" ? "race" : text === "L" ? "lost-working" : "idle";
      permissionOpen = wakeMode === "permission";
      raceArmed = wakeMode === "race";
      if (wakeMode === "permission") process.stdout.write("\\x1b[2J\\x1b[HAllow permission? Enter to approve");
      else if (wakeMode === "lost-working") process.stdout.write("\\x1b[2J\\x1b[HWorking interrupt");
      else renderWake();
      hookReady();
      return;
    }
    // Arm an input-state transition without redrawing. The menu opens at the
    // next input, after Foom's screen check and before that key is interpreted.
    if (raceArmed) { permissionOpen = true; raceArmed = false; }
    if (text === "\\x1b") {
      cancels++;
      if (permissionOpen) { permissionOpen = false; record("wake-denied", "denied"); process.stdout.write("\\x1b[2J\\x1b[HPermission cancelled"); }
      else renderWake();
      record("wake-cancels", String(cancels));
      return;
    }
    if (text.includes("Foom: child events")) {
      if (permissionOpen) record("wake-approved", "BUG");
      wakes++; record("wake-lines", JSON.stringify({ wakes, text })); return;
    }
    record("wake-unexpected", text); return;
  }`,
  );
  const waitingFixture = FAKE_ORCHESTRATED_CLAUDE.replace(
    '  if (key.toString() === "q") process.exit(0);',
    `  if (key.toString() === "q") process.exit(0);
  if (!isChild && ["w", "i", "?"].includes(key.toString())) {
    const title = key.toString() === "w" ? "◐ Working" : "✳ Claude Code";
    const line = key.toString() === "?" ? "Continue? (y/n)" : "Ready";
    process.stdout.write("\\x1b[2J\\x1b[H\\x1b]0;" + title + "\\x07" + line + "\\r\\n");
    return;
  }`,
  );
  await writeFile(
    path.join(bin, "claude"),
    phase === "wake"
      ? wakeFixture
      : ["waiting", "unread", "decisions"].includes(phase)
        ? waitingFixture
        : ["resume", "resume-revoked"].includes(phase)
          ? FAKE_ORCHESTRATED_CLAUDE.replace(
              'process.stdout.write("FOOM_AGENT_READY',
              `
const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
const hook = require("node:child_process").spawn("sh", ["-c", settings.hooks.UserPromptSubmit[0].hooks[0].command], { stdio: ["pipe", "ignore", "inherit"] });
hook.stdin.end(JSON.stringify({ session_id: "saved-1081", hook_event_name: "UserPromptSubmit" }));
process.stdout.write("FOOM_AGENT_READY`,
            )
          : FAKE_ORCHESTRATED_CLAUDE,
  );
  if (cliOnly) {
    await writeFile(
      path.join(bin, "agy"),
      FAKE_ORCHESTRATED_CLAUDE.replace("2.1.296 (Claude Code)", "1.2.13 (Antigravity)")
        .replace("--mcp-config <configs...>", "--prompt-interactive <prompt>")
        .replace(
          'if (args[0] === "--help") { console.log(',
          'if (args[0] === "--help") { console.error(',
        )
        .replace('Load MCP servers"); process.exit(0);', 'Load MCP servers"); process.exit(2);'),
    );
    await chmod(path.join(bin, "agy"), 0o755);
  }
  // Screen-only Codex stand-in: no hooks/MCP advertised and no notifier consent.
  const providerScreens = {
    "@": "Selected model is at capacity",
    "#": "■ rate limit exceeded: Please try again in 10s.",
    $: "Approaching rate limits\nSwitch to gpt-6-luna for lower credit usage?\nKeep current model\nenter select · esc back",
  };
  await writeFile(
    path.join(bin, "codex"),
    FAKE_ORCHESTRATED_CLAUDE.replace("2.1.296 (Claude Code)", "codex-cli 0.160.1")
      .replace("--settings <file-or-json>  Load settings", "--no-alt-screen")
      .replace(
        "  if (isChild) {",
        `  if (isChild && ${JSON.stringify(providerScreens)}[key.toString()]) {
        process.stdout.write("\\x1b[2J\\x1b[H" + ${JSON.stringify(providerScreens)}[key.toString()].replaceAll("\\n", "\\r\\n") + "\\r\\n");
        return;
      }
      if (isChild) {`,
      ),
  );
  await chmod(path.join(bin, "codex"), 0o755);
  await chmod(path.join(bin, "claude"), 0o755);
  // Only the fake agent and system tools: real agents on PATH write their own state when probed.
  await symlink(process.execPath, path.join(bin, "node"));
  const git = (...args) =>
    isolatedGit(["-c", "user.name=Foom", "-c", "user.email=foom@example.com", ...args], {
      cwd: repo,
    });
  git("init", "-q", "-b", "main");
  if (phase !== "no-commits") git("commit", "-q", "--allow-empty", "-m", "init");
  const forgeState = path.join(root, "decision-forge.json");
  const decisionHead = "a".repeat(64);
  const decisionForge = async (headRefOid) => {
    const temporary = `${forgeState}.tmp`;
    await writeFile(
      temporary,
      JSON.stringify({
        pr: { headRefOid, headRefName: "main" },
        checks: [{ bucket: "pass" }],
      }),
    );
    await rename(temporary, forgeState);
  };
  if (phase === "decisions") {
    git("remote", "add", "origin", "https://github.com/fixture/offline.git");
    await writeFile(path.join(bin, "gh"), FAKE_GH, { mode: 0o755 });
    await decisionForge(decisionHead);
    await writeFile(
      path.join(repo, "shots.html"),
      `<!doctype html>
      <meta charset="utf-8"><meta http-equiv="refresh" content="0; url=/escape.html">
      <style>body { background: rgb(38, 70, 120); color: white; padding: 18px; font: 18px sans-serif }</style>
      <h1>Approvals · 3</h1><p>Two clean removals · One checkout has local files</p>
      <script>document.body.style.background = "red"; window.top.location = "app://bundle/index.html";</script>
      <a href="/escape.html">Open outside this preview</a>`,
    );
    await writeFile(
      path.join(repo, "escape.html"),
      '<body style="background: green">Navigated</body>',
    );
    const outside = path.join(root, "outside.html");
    await writeFile(outside, '<body style="background: green">Outside checkout</body>');
    await symlink(outside, path.join(repo, "outside.html"));
  }
  const credentials = path.join(root, "credentials.json");
  const app = await launchApp(context, {
    fixture: "agent",
    unreadReminderClock: phase === "unread",
    ...(phase === "pressure"
      ? {
          hostResources: {
            cores: 4,
            load: [4, 0, 0],
            memoryTotal: 16 * 1024 ** 3,
            memoryAvailable: 8 * 1024 ** 3,
          },
        }
      : {}),
    args: [
      `--user-data-dir=${path.join(root, "user-data")}`,
      ...(captureGrant ? ["--force-device-scale-factor=2"] : []),
    ],
    env: {
      HOME: home,
      PATH: phase === "decisions" ? [bin, "/usr/bin", "/bin"].join(path.delimiter) : bin,
      ...(phase === "decisions" ? { TEST_FORGE_STATE: forgeState } : {}),
      TEST_FAKE_CREDENTIALS: credentials,
      TEST_CHILD_INPUT: phase === "children" ? "1" : "0",
    },
  });
  const page = await boardPage(app);
  if (captureGrant) {
    await sizeTileBoard(app, page, 1500, 950);
    const native = await app.browserWindow(page);
    try {
      await native.evaluate((window) => window.center());
    } finally {
      await native.dispose();
    }
    await expect.poll(() => page.evaluate(() => devicePixelRatio)).toBe(2);
    await evaluateSettings(page, () =>
      window.desktop.saveSetup({ interfaceTheme: "eclipse-dark" }),
    );
  }
  if (compactCleanup) {
    await app.evaluate(({ BrowserWindow }) => {
      const board = BrowserWindow.getAllWindows().find(
        (window) => window.webContents.getURL() === "app://bundle/index.html",
      );
      // Linux lacks macOS's title-bar inset at the same outer minimum height.
      // Set the fixture's minimum explicitly so native clamping cannot hide it.
      board.setMinimumSize(900, 612);
      board.setContentSize(900, 612);
    });
    await expect.poll(() => page.evaluate(() => innerHeight)).toBe(612);
  }
  await app.evaluate(({ dialog }, directory) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] });
  }, repo);
  const repository = await page.evaluate(async () => (await window.desktop.addRepository()).path);
  const claude = await page.evaluate(async () =>
    (await window.desktop.scanAgents(false)).agents.find((agent) => agent.id === "claude"),
  );
  assert.equal(claude.mcp, true, `Fake agent lacks MCP: ${JSON.stringify(claude)}`);
  const read = async (name) => JSON.parse(await readFile(`${credentials}.${name}`, "utf8"));

  if (phase === "attachment" && !cliOnly) {
    await app.evaluate((_electron, fixture) => {
      const load = process.getBuiltinModule("module").createRequire(fixture);
      const { captureTimers } = load(fixture);
      const { ControlService } = load("../../build/main/control/service.js");
      const prepare = ControlService.prototype.prepare;
      ControlService.prototype.prepare = function (...args) {
        const grant = prepare.apply(this, args);
        const bind = grant.bind;
        grant.bind = (terminalId, mcp) => {
          if (!mcp) return bind(terminalId, mcp);
          const timers = new Map();
          const result = captureTimers(() => bind(terminalId, mcp), timers);
          ControlService.prototype.prepare = prepare;
          globalThis.attachmentTimers = [...timers.values()];
          return result;
        };
        return grant;
      };
    }, require.resolve("./main-timer-fixture.js"));
  }

  await page.evaluate(
    ({ repository, run }) =>
      window.desktop.sidebarCommand({ kind: "launch", repository, worktree: repository, run }),
    { repository, run: cliOnly ? "agy" : "claude" },
  );
  await waitForFixtureRecord(
    `${credentials}.${path.basename(repo)}`,
    [],
    AbortSignal.any([context.signal, AbortSignal.timeout(deadline(15000))]),
  );
  const parent = await read(path.basename(repo));
  // Per-launch MCP with an environment-sourced header; no token in argv or the file.
  if (cliOnly) {
    assert.equal(parent.mcp, null);
    assert.ok(parent.args.includes("--prompt-interactive"));
    assert.ok(parent.args.some((arg) => arg.includes("foom whoami --json lists your current")));
  } else {
    assert.ok(parent.args.includes("--mcp-config"));
    const server = Object.values(parent.mcp.mcpServers)[0];
    assert.equal(server.headers.Authorization, "Bearer ${FOOM_CONTROL_TOKEN}");
  }
  assert.ok(!JSON.stringify(parent.args).includes(parent.controlToken));
  let requestId = 0;
  let parentId;
  let elevated = false;
  const directCall = async (token, method, params = {}, headers = {}) => {
    const response = await fetch(parent.controlUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...headers,
      },
      body: JSON.stringify({ version: 1, instanceId: parent.instanceId, method, params }),
    });
    return { status: response.status, body: await response.json() };
  };
  const call = async (token, method, params = {}) => {
    if (
      cliOnly &&
      elevated &&
      token === parent.controlToken &&
      (method !== "whoami" || phase === "no-commits")
    ) {
      const args = [method.replaceAll("_", "-")];
      if (phase === "no-commits") args.push("--json");
      if (params.branch) args.push(params.branch);
      if (params.worktreeId) args.push(params.worktreeId);
      if (params.id) args.push(params.id);
      if (params.errors) args.push("--errors");
      if (params.includeHosts) args.push("--include-hosts");
      if (params.section) args.push("--section", params.section);
      if (params.page !== undefined) args.push("--page", String(params.page));
      if (params.ids) args.push(...params.ids);
      for (const [key, flag] of [
        ["idempotencyKey", "--idempotency-key"],
        ["agent", "--agent"],
        ["model", "--model"],
        ["effort", "--effort"],
        ["prompt", "--prompt"],
        ["lines", "--lines"],
        ["timeoutMs", "--timeout-ms"],
        ["revision", "--revision"],
        ["verdictId", "--verdict-id"],
        ["text", "--text"],
        ["keys", "--keys"],
      ])
        if (params[key] !== undefined) args.push(flag, String(params[key]));
      if (params.after) args.push("--after", JSON.stringify(params.after));
      const id = ++requestId;
      await page.evaluate(({ parentId, text }) => window.desktop.input(parentId, text), {
        parentId,
        text: JSON.stringify({ id, args }) + "\n",
      });
      const file = `${credentials}.response-${id}`;
      // One existing command budget covers transport and operation completion;
      // observing a CLI timeout must not start another full wait window.
      const expires = Date.now() + deadline(40000);
      const remaining = () => Math.max(1, expires - Date.now());
      // The fixture renames a fully written response into place after the CLI exits.
      await waitForFixtureRecord(
        file,
        [],
        AbortSignal.any([context.signal, AbortSignal.timeout(remaining())]),
      );
      const result = JSON.parse(await readFile(file, "utf8"));
      const response = {
        status: result.code === 0 ? 200 : result.code === 3 ? 403 : 400,
        body: JSON.parse(result.stdout || result.stderr),
      };
      // A lost mutation response is explicitly ambiguous. Reconcile the same key
      // without repeating the mutation, within the existing command budget.
      if (result.code === 6 && response.body.error === "unknown_outcome" && params.idempotencyKey) {
        assert.equal(response.body.idempotencyKey, params.idempotencyKey);
        const lookup = () =>
          directCall(token, "operation_status", { idempotencyKey: params.idempotencyKey });
        const accepted = await lookup();
        if (accepted.status !== 200) return response;
        if (accepted.body.result.status === "running") {
          await expect
            .poll(
              async () => {
                const workspace = await page.evaluate(() => window.desktop.workspace());
                const role = workspace.terminals.find((row) => row.id === parentId)?.orchestration;
                return role?.history?.find((entry) => entry.id === accepted.body.result.operationId)
                  ?.status;
              },
              { timeout: remaining() },
            )
            .toMatch(/^(pending_confirmation|succeeded|failed|declined|cancelled|indeterminate)$/);
        }
        return lookup();
      }
      return response;
    }
    return directCall(token, method, params);
  };
  const ordinary = await call(parent.controlToken, "whoami");
  assert.equal(ordinary.body.result.role, "agent");
  assert.ok(!ordinary.body.result.capabilities.includes("launch"));
  parentId = ordinary.body.result.terminalId;
  assert.equal(
    (await call(parent.controlToken, "create_worktree", { idempotencyKey: "early", branch: "x" }))
      .status,
    403,
  );

  // Cache the MCP list before the human grants the role, as real clients do.
  let handoffSession;
  let handoffRequest = 0;
  const handoffMcp = async (method, params = {}, headers = {}) => {
    const response = await fetch(parent.controlUrl.replace("/control/v1", "/mcp"), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${parent.controlToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(handoffSession ? { "Mcp-Session-Id": handoffSession } : {}),
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        ...(method.startsWith("notifications/") ? {} : { id: ++handoffRequest }),
        method,
        params,
      }),
    });
    assert.ok([200, 202].includes(response.status), `MCP ${method}: HTTP ${response.status}`);
    handoffSession ||= response.headers.get("mcp-session-id");
    return response.status === 202 ? undefined : (await response.json()).result;
  };
  if (phase === "handoff") {
    await handoffMcp("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "fixture", version: "1" },
    });
    await handoffMcp("notifications/initialized");
    const listed = await handoffMcp("tools/list");
    const readHandoff = listed.tools.find((tool) => tool.name === "read_handoff");
    assert.match(readHandoff?.description, /^Orchestrator only:/);
    const refused = await handoffMcp("tools/call", {
      name: "read_handoff",
      arguments: { id: "child" },
    });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /^forbidden: you are not this repository's.*call whoami/);
  }

  // The human grants the role from the session menu; the agent keeps running.
  const parentRow = page
    .locator(".session-entry")
    .filter({ has: page.locator(`[data-drag-session="${parentId}"]`) });
  const openGrant = async (id = parentId) => {
    await page
      .locator(`[data-drag-session="${id}"]`)
      .getByRole("button", { name: /^Actions for/ })
      .click();
    await page.getByRole("menuitem", { name: "Make orchestrator…" }).click();
    return confirmationPage(app, /^Make .+ the Foom orchestrator\?$/);
  };
  if (captureGrant) {
    const branches = [
      "ledger/backfill-settlement-exchange-rate-adjustments",
      "ledger/reconcile-duplicate-merchant-payout-events",
      "risk/add-audit-trail-for-manual-transfer-reviews",
      "payments/verify-retry-behavior-for-delayed-webhooks",
      "payments/review-international-refund-idempotency",
      "infra/prepare-quarter-end-reporting-database-migration",
      "infra/validate-read-replica-failover-during-replays",
      "support/trace-disputed-payouts-across-regions",
    ];
    for (const branch of branches) {
      const worktree = path.join(root, "checkouts", branch);
      git("worktree", "add", "-qb", branch, worktree);
      await page.evaluate(
        ({ repository, worktree }) =>
          window.desktop.sidebarCommand({ kind: "launch", repository, worktree, run: "shell" }),
        { repository, worktree },
      );
    }
    await expect(page.locator(".session-entry")).toHaveCount(branches.length + 1);
  }
  const waitingChip = page.getByRole("button", { name: /approvals? waiting$/ });
  if (phase === "grant-dialog") {
    const second = await page.evaluate(async (checkout) => {
      const confirmations = window.desktop.confirmations;
      const armed = new Promise((resolve) => {
        const unsubscribe = confirmations.subscribe((arm) => {
          if (!arm) return;
          unsubscribe();
          resolve(arm);
        });
      });
      const launch = window.desktop.sidebarCommand({
        kind: "launch",
        repository: checkout,
        worktree: checkout,
        run: "claude",
      });
      const arm = await Promise.race([armed, launch.then(() => null)]);
      if (!arm) throw new Error("Shared checkout launch did not arm");
      // Main requires a 300 ms interval between arming and confirming.
      await new Promise((resolve) => setTimeout(resolve, 310));
      await confirmations.confirm(arm);
      return launch;
    }, repository);
    assert.ok(second?.terminalId && second.terminalId !== parentId);
    const otherDialog = await openGrant(second.terminalId);
    await expect(
      otherDialog.getByText(`Claude Code · ${second.terminalId}`, { exact: true }),
    ).toBeVisible();
    await otherDialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(otherDialog.getByRole("alertdialog")).toBeHidden();

    const refused = await directCall(parent.controlToken, "make_orchestrator", {
      id: parentId,
      userAction: true,
    });
    assert.equal(refused.body.error, "forbidden");
    const nativeBoard = await app.browserWindow(page);
    const boardId = await nativeBoard.evaluate((window) => window.id);
    await nativeBoard.dispose();
    for (const dismiss of ["cancel", "close", "accept"]) {
      const dialog = await openGrant();
      await expect(dialog.getByText(`Claude Code · ${parentId}`, { exact: true })).toBeVisible();
      const native = await app.browserWindow(dialog);
      try {
        await expect
          .poll(() =>
            native.evaluate((window) => ({
              visible: window.isVisible(),
              focused: window.isFocused(),
              parent: window.getParentWindow()?.id,
            })),
          )
          .toEqual({ visible: true, focused: true, parent: boardId });
        await expect(waitingChip).toHaveCount(0);
        assert.equal((await call(parent.controlToken, "whoami")).body.result?.role, "agent");
        if (dismiss === "accept") {
          if (captureGrant) captureConfirmationDesktop("1306-make-orchestrator");
          await dialog.getByRole("button", { name: "Make orchestrator", exact: true }).click();
        } else if (dismiss === "cancel") {
          await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
        } else {
          await native.evaluate((window) => window.close());
        }
        await expect.poll(() => native.evaluate((window) => window.isVisible())).toBe(false);
      } finally {
        await native.dispose();
      }
      await expect
        .poll(async () => (await call(parent.controlToken, "whoami")).body.result?.role)
        .toBe(dismiss === "accept" ? "orchestrator" : "agent");
      await expect(waitingChip).toHaveCount(0);
    }
    return;
  }
  const confirmation = await openGrant();
  await expect(
    confirmation.getByRole("heading", {
      name: `Make ${cliOnly ? "Antigravity" : "Claude Code"} the Foom orchestrator?`,
    }),
  ).toBeVisible();
  await expect(confirmation.getByText(/model provider/)).toBeVisible();
  const resumeDisclosure = confirmation.getByText(
    "Until Foom restarts, Resume in this exited tile can restore its role and children without asking again. Revoke cancels this.",
  );
  const restartDisclosure = confirmation.getByText(
    "A role running at quit is restored on launch without asking when “Restore sessions on launch” is on (the default).",
  );
  if (cliOnly) {
    await expect(restartDisclosure).toHaveCount(0);
    await expect(resumeDisclosure).toHaveCount(0);
    await expect(confirmation.getByText("Revoke orchestrator ends its access.")).toBeVisible();
  } else {
    await expect(restartDisclosure).toBeVisible();
    await expect(resumeDisclosure).toBeVisible();
    await expect(
      confirmation.getByText("Revoke orchestrator ends its access and cancels automatic recovery."),
    ).toBeVisible();
  }
  await expect(confirmation.getByText(/Re-granting this tile before Foom restarts/)).toBeVisible();
  if (phase === "resume-revoked")
    await confirmation.screenshot({ path: evidencePath("1081-resume-disclosure.png") });
  await confirmation.getByRole("button", { name: "Make orchestrator", exact: true }).click();
  await expect
    .poll(async () => (await call(parent.controlToken, "whoami")).body.result?.role)
    .toBe("orchestrator");
  elevated = true;
  const whoami = await call(parent.controlToken, "whoami");
  assert.ok(whoami.body.result.capabilities.includes("launch"));
  assert.equal(whoami.body.result.terminalId, parentId);

  if (phase === "no-commits") {
    const control = (method, params, headers) =>
      directCall(parent.controlToken, method, params, headers);
    const details = { "Foom-Control-Error-Details": "1" };
    const oldConsole = { ...details, "Foom-Control-Launch-Refusals": "1" };
    const refusals = { "Foom-Control-No-Commits": "1" };
    const mcpTool = (name, args = {}, headers) =>
      handoffMcp("tools/call", { name, arguments: args }, headers);
    const message =
      "This repository has no commits yet. Make an initial commit on the default branch first.";
    assert.equal("launchReasons" in whoami.body.result, false);
    assert.equal("removalReasons" in whoami.body.result, false);
    const state = (await call(parent.controlToken, "session_state", { id: parentId })).body.result;
    const withHosts = (
      await call(parent.controlToken, "session_state", { id: parentId, includeHosts: true })
    ).body.result;
    assert.equal("hosts" in state, false);
    assert.ok(withHosts.hosts.some(({ host }) => host === null));
    if (cliOnly) {
      const catalog = await call(parent.controlToken, "whoami", { errors: true });
      assert.equal(catalog.body.result.launchReasons["no-commits"], message);
      const args = { section: "orchestrator-playbook" };
      const first = (await call(parent.controlToken, "manual", args)).body.result;
      assert.match(first.text, /\n\n$/u);
      assert.equal(first.nextPage, 1);
      const next = (await call(parent.controlToken, "manual", { ...args, page: first.nextPage }))
        .body.result;
      assert.equal(next.page, first.nextPage);
      const created = await call(parent.controlToken, "create_worktree", {
        branch: "main",
        idempotencyKey: "empty-create-cli",
      });
      assert.equal(created.body.result.reason, "no-commits");
      assert.equal(created.body.result.detail, message);
      const launched = await call(parent.controlToken, "launch", {
        worktreeId: "missing",
        agent: "agy",
        idempotencyKey: "empty-launch-cli",
      });
      assert.deepEqual(launched.body, { error: "no-commits", message });
      assert.equal(git("for-each-ref").toString(), "");
      return;
    }
    await handoffMcp("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "fixture", version: "1" },
    });
    await handoffMcp("notifications/initialized");
    const errors = { errors: true };
    const legacyCatalog = (await control("whoami", errors)).body.result;
    assert.equal("no-commits" in legacyCatalog.launchReasons, false);
    const catalog = (await control("whoami", errors, refusals)).body.result;
    assert.equal(catalog.launchReasons["no-commits"], message);
    assert.equal("launchReasons" in (await mcpTool("whoami")).structuredContent, false);
    assert.equal(
      "no-commits" in (await mcpTool("whoami", errors)).structuredContent.launchReasons,
      false,
    );
    assert.equal(
      (await mcpTool("whoami", errors, refusals)).structuredContent.launchReasons["no-commits"],
      message,
    );
    assert.equal(
      "hosts" in (await mcpTool("session_state", { id: parentId })).structuredContent,
      false,
    );
    assert.deepEqual(
      (await mcpTool("session_state", { id: parentId, includeHosts: true })).structuredContent
        .hosts,
      withHosts.hosts,
    );
    // The opt-in results restore the baseline fields. The old manual discovery had no CLI label.
    const baseline = {
      ...legacyCatalog,
      tools: legacyCatalog.tools.map((tool) =>
        tool.name === "manual" ? { name: "manual" } : tool,
      ),
    };
    context.diagnostic(
      JSON.stringify({
        whoami: [
          Buffer.byteLength(JSON.stringify(baseline)),
          Buffer.byteLength(JSON.stringify(whoami.body.result)),
        ],
        session_state: [
          Buffer.byteLength(JSON.stringify(withHosts)),
          Buffer.byteLength(JSON.stringify(state)),
        ],
      }),
    );

    const mcpCreateArgs = { branch: "main", idempotencyKey: "empty-create-mcp" };
    const mcpLegacy = await mcpTool("create_worktree", mcpCreateArgs);
    assert.equal(mcpLegacy.structuredContent.status, "indeterminate");
    assert.equal(mcpLegacy.structuredContent.reason, "uncertain");
    assert.equal("detail" in mcpLegacy.structuredContent, false);
    assert.deepEqual(await mcpTool("create_worktree", mcpCreateArgs), mcpLegacy);
    const mcpModern = await mcpTool("create_worktree", mcpCreateArgs, refusals);
    assert.equal(mcpModern.structuredContent.reason, "no-commits");
    assert.equal(mcpModern.structuredContent.detail, message);
    assert.deepEqual(await mcpTool("create_worktree", mcpCreateArgs, refusals), mcpModern);
    const mcpLookup = { idempotencyKey: mcpCreateArgs.idempotencyKey };
    assert.deepEqual(await mcpTool("operation_status", mcpLookup), mcpLegacy);
    assert.deepEqual(await mcpTool("operation_status", mcpLookup, refusals), mcpModern);

    const create = { branch: "main", idempotencyKey: "empty-create" };
    const legacy = await control("create_worktree", create);
    assert.equal(legacy.body.result.status, "indeterminate");
    assert.equal(legacy.body.result.reason, "uncertain");
    assert.equal("detail" in legacy.body.result, false);
    assert.deepEqual(await control("create_worktree", create, details), legacy);
    assert.deepEqual(await control("create_worktree", create, oldConsole), legacy);
    const result = await control("create_worktree", create, refusals);
    assert.equal(result.body.result.reason, "no-commits");
    assert.equal(result.body.result.detail, message);

    const launch = { worktreeId: "missing", agent: "claude", idempotencyKey: "empty-launch" };
    const oldLaunch = await control("launch", launch);
    assert.deepEqual(oldLaunch, { status: 404, body: { error: "not_found" } });
    assert.deepEqual(
      await control("launch", { ...launch, idempotencyKey: "empty-launch-details" }, details),
      oldLaunch,
    );
    const modernLaunch = await control(
      "launch",
      { ...launch, idempotencyKey: "empty-launch-refusals" },
      refusals,
    );
    assert.deepEqual(modernLaunch, { status: 404, body: { error: "no-commits", message } });
    const mcpLaunchArgs = { ...launch, idempotencyKey: "empty-launch-mcp" };
    assert.deepEqual(await mcpTool("launch", mcpLaunchArgs), {
      isError: true,
      content: [{ type: "text", text: "not_found" }],
    });
    const mcpLaunch = await mcpTool(
      "launch",
      { ...mcpLaunchArgs, idempotencyKey: "empty-launch-mcp-opted-in" },
      refusals,
    );
    assert.equal(mcpLaunch.isError, true);
    assert.deepEqual(mcpLaunch.structuredContent, { error: "no-commits", message });
    const lookupLaunch = { idempotencyKey: mcpLaunchArgs.idempotencyKey };
    assert.equal(
      (await mcpTool("operation_status", lookupLaunch)).structuredContent.reason,
      "refused",
    );
    assert.equal(
      (await mcpTool("operation_status", lookupLaunch, refusals)).structuredContent.reason,
      "no-commits",
    );
    assert.ok(mcpLaunch.content[0].text.includes(message));
    const status = await control(
      "operation_status",
      { idempotencyKey: launch.idempotencyKey },
      refusals,
    );
    assert.equal(status.body.result.reason, "no-commits");
    assert.equal(status.body.result.detail, message);
    const olderStatus = await control(
      "operation_status",
      { idempotencyKey: launch.idempotencyKey },
      details,
    );
    assert.equal(olderStatus.body.result.reason, "refused");
    assert.equal("detail" in olderStatus.body.result, false);
    assert.equal(git("for-each-ref").toString(), "");

    git("commit", "-q", "--allow-empty", "-m", "Existing history");
    git("branch", "retained");
    git("update-ref", "-d", "refs/heads/main");
    const historyCreate = await control(
      "create_worktree",
      { ...create, idempotencyKey: "unborn-with-history-create" },
      refusals,
    );
    assert.equal(historyCreate.body.result.status, "indeterminate");
    assert.equal(historyCreate.body.result.reason, "uncertain");
    assert.equal("detail" in historyCreate.body.result, false);
    assert.deepEqual(
      await control(
        "launch",
        { ...launch, idempotencyKey: "unborn-with-history-launch" },
        refusals,
      ),
      oldLaunch,
    );
    return;
  }

  if (phase === "decisions") {
    const control = async (method, params) => {
      const reply = await directCall(parent.controlToken, method, params);
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
      return reply.body.result;
    };
    const created = await control("create_worktree", {
      branch: "decision-head",
      idempotencyKey: "decisions-worktree",
    });
    assert.equal(created.status, "succeeded");
    const repositoryId = whoami.body.result.repository;
    const subject = { pullRequest: 340, headSha: decisionHead };
    const options = [
      { id: "approve", label: "Approve screenshots", hint: "Use the current draft assets" },
      { id: "revise", label: "Request changes" },
    ];
    const defaultSize = await page.evaluate(() => [window.innerWidth, window.innerHeight]);
    const shortSize = [1280, 656];
    const traceDecisions = process.env.FOOM_DECISION_TRACE === "1";
    const { startPreviewTrace, startSubjectTrace } = require("./decision-trace.js");
    const captureReview = process.env.FOOM_SCREENSHOTS === "1";
    const captureNative = captureReview && process.platform === "linux";
    const contentSize = () =>
      app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()
          .find((window) => window.webContents.getURL() === "app://bundle/index.html")
          .getContentSize(),
      );
    const resize = async (size) => {
      await app.evaluate(
        ({ BrowserWindow }, { size: [width, height], captureNative }) => {
          const window = BrowserWindow.getAllWindows().find(
            (window) => window.webContents.getURL() === "app://bundle/index.html",
          );
          if (captureNative) window.setPosition(0, 0);
          window.setContentSize(width, height);
        },
        { size, captureNative },
      );
      // A native window can be clamped to the display's work area.
      await expect
        .poll(async () => {
          const native = await contentSize();
          const viewport = await page.evaluate(() => [window.innerWidth, window.innerHeight]);
          return viewport.every(
            (length, index) => length === native[index] && length <= size[index],
          );
        })
        .toBe(true);
    };
    const theme = async (base) => {
      await evaluateSettings(
        page,
        (mode) => window.desktop.saveSetup({ interfaceTheme: `eclipse-${mode}` }),
        base,
      );
      await expect
        .poll(() => page.evaluate(() => document.documentElement.style.colorScheme))
        .toBe(base);
    };
    await resize(shortSize);
    await parentRow.locator(":scope > .board-row").click();
    await expect(page.locator(".tile-terminal")).toBeVisible();
    const sharp = require("sharp");
    const panels = [];
    for (const base of ["dark", "light"]) {
      await theme(base);
      const screenshot = await page.screenshot({ scale: "css" });
      if (base === "dark") {
        await sharp(screenshot)
          .extract({ left: 0, top: 0, width: 580, height: 380 })
          .png()
          .toFile(path.join(repo, "board-panel.png"));
      }
      const input = await sharp(screenshot)
        .resize(870, 880, { fit: "cover", position: "left" })
        .png()
        .toBuffer();
      panels.push({ input, left: panels.length * 870, top: 0 });
    }
    await sharp({ create: { width: 1740, height: 880, channels: 3, background: "black" } })
      .composite(panels)
      .png()
      .toFile(path.join(repo, "board-comparison.png"));
    const summary = page.locator(".board-summary");
    const boardButton = (count) =>
      page.getByRole("button", {
        name: count
          ? `Open message board, ${count} decision${count === 1 ? "" : "s"}`
          : "Open message board",
        exact: true,
      });
    const divider = page.getByRole("separator", { name: "Sidebar width" });
    const sidebar = page.locator(".sidebar-shell");
    const footer = page.locator(".sidebar-footer");
    const footerLayout = () =>
      footer.evaluate((element) => {
        const box = (node) => {
          const { x, y, width, height } = node.getBoundingClientRect();
          return [x, y, width, height];
        };
        return [
          box(element),
          ...Array.from(
            element.querySelectorAll(
              ".message-board-toggle, .footer-zoom, .master-volume, .config-gear",
            ),
            box,
          ),
        ];
      });
    const footerAt = async (width) => {
      await expect(divider).toHaveAttribute("aria-valuenow", String(width));
      await expect.poll(async () => (await sidebar.boundingBox()).width).toBe(width);
      return footerLayout();
    };
    const footerWidths = async () => {
      const regular = await footerAt(300);
      await divider.press("Home");
      const narrow = await footerAt(240);
      await divider.dblclick();
      await footerAt(300);
      return { regular, narrow };
    };
    await expect(boardButton(0)).toHaveText("Board");
    await expect(summary).toContainText("0 need you");
    const baseline = await footerWidths();
    const center = ([, y, , height]) => y + height / 2;
    for (const [, , zoom, volume, gear] of Object.values(baseline)) {
      assert.equal(center(zoom), center(volume));
      assert.equal(center(zoom), center(gear));
    }
    assert.equal(center(baseline.regular[1]), center(baseline.regular[2]));
    const verifyFooter = async (count) => {
      await expect(boardButton(count)).toHaveText(`Board ◇ ${count}`);
      await expect(summary).toContainText("1 need you");
      assert.deepEqual(await footerWidths(), baseline);
    };
    const pill = (count) =>
      page.getByRole("button", {
        name: `${count} ${count === 1 ? "decision" : "decisions"} needed from you`,
        exact: true,
      });
    const dialog = page.getByRole("dialog", { name: / · decisions/ });
    await writeFile(
      path.join(repo, "document.html"),
      `<a href="/escape.html">Related page</a>
      <a id="external" href="https://example.invalid/decision-link">External page</a>
      <script>
        window.open("https://example.invalid/decision-startup");
        window.attemptedPopup = true;
      </script>`,
    );
    const regressions = await control("board_post", {
      to: [repositoryId],
      title: "Preview files",
      text: "Review both files",
      kind: "question",
      idempotencyKey: "decision-preview-files",
      questions: [
        { title: "Review the document?", options, preview: { path: "document.html" } },
        {
          title: "Review the screenshot?",
          detail:
            "Compare the preview with the approved layout. Check that the labels remain readable, " +
            "the selected state is clear, and the navigation controls are visible. ".repeat(9),
          options: [
            ...options,
            { id: "defer", label: "Review later" },
            { id: "replace", label: "Use another screenshot" },
          ],
          preview: { path: "board-panel.png" },
        },
      ],
    });
    assert.equal(regressions.status, "succeeded");
    const previewThread = regressions.resultId;
    const previewPost = (await control("board_read", { thread: previewThread })).posts[0].id;
    const parentTile = page.locator('.terminal-tile[data-kind="agent"]');
    const finishPreview = traceDecisions && (await startPreviewTrace(app, page));
    await parentTile.getByRole("button", { name: "Maximize tile" }).click();
    await expect(parentTile).toHaveAttribute("data-maximized", "true");
    const hide = dialog.getByRole("button", { name: "Hide", exact: true });
    const documentPreview = dialog.getByRole("button", {
      name: "Open preview tile for document.html",
    });
    await pill(2).click();
    const documentTiles = page.locator("[data-preview-id]").filter({ hasText: "document.html" });
    await expect(documentTiles).toHaveCount(0);
    const concurrentOpens = await page.evaluate(
      (post) =>
        Promise.all([
          window.desktop.messageBoard.openPreview({ post, index: 0 }),
          window.desktop.messageBoard.openPreview({ post, index: 0 }),
        ]),
      previewPost,
    );
    assert.deepEqual(concurrentOpens, [true, true]);
    await expect(documentTiles).toHaveCount(1);
    const firstTile = documentTiles.first();
    const firstId = await firstTile.getAttribute("data-preview-id");
    const registeredIds = await page.evaluate(async () =>
      (await window.desktop.sidebarInventory()).previews
        .filter((preview) => preview.relativePath === "document.html")
        .map((preview) => preview.id),
    );
    assert.deepEqual(registeredIds, [firstId]);
    await pollPreviewContents(app, firstId, "window.attemptedPopup", {
      requireAttached: false,
    }).toBe(true);
    try {
      await documentPreview.click();
    } finally {
      if (finishPreview) await finishPreview(context);
    }
    assert.equal(await page.evaluate(() => document.hasFocus()), true);
    await expect(documentPreview).toBeFocused();
    await expect(parentTile).toHaveAttribute("data-maximized", "false");
    await expect(documentTiles).toHaveCount(1);
    await app.evaluate(({ webContents }, id) => {
      const contents = webContents
        .getAllWebContents()
        .find((entry) => entry.getURL() === `foom-preview://${id}/document.html`);
      const execute = contents.executeJavaScriptInIsolatedWorld;
      contents.executeJavaScriptInIsolatedWorld = function (world, scripts, ...args) {
        if (world !== 999 || scripts[0]?.code !== "[window.scrollX, window.scrollY]")
          return execute.call(this, world, scripts, ...args);
        contents.executeJavaScriptInIsolatedWorld = execute;
        return new Promise((resolve) => {
          globalThis.releaseDecisionScroll = () => resolve([0, 0]);
        });
      };
    }, firstId);
    const reloading = page.evaluate((id) => window.desktop.previews.reload(id), firstId);
    try {
      await expect
        .poll(() => app.evaluate(() => Boolean(globalThis.releaseDecisionScroll)))
        .toBe(true);
      assert.equal(
        await page.evaluate(
          (post) => window.desktop.messageBoard.openPreview({ post, index: 0 }),
          previewPost,
        ),
        true,
      );
      await expect(documentTiles).toHaveCount(1);
      await expect(firstTile).toHaveAttribute("data-preview-id", firstId);
    } finally {
      await app.evaluate(() => {
        globalThis.releaseDecisionScroll?.();
        delete globalThis.releaseDecisionScroll;
      });
      await reloading;
    }
    await hide.click();
    await expect(dialog).toBeHidden();
    await expect(firstTile).toHaveAttribute("data-behind", "false");
    await pollPreviewContents(app, firstId, "location.pathname").toBe("/document.html");
    // Let the composition frame send its uncover IPC before scripting a link click.
    await page.evaluate(async (id) => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      await window.desktop.previews.describe(id);
    }, firstId);
    await previewContents(app, firstId, "document.querySelector('#external').click()");
    const popup = await confirmationPage(app, /^Open this link/);
    await expect(
      popup.getByText("https://example.invalid/decision-link", { exact: true }),
    ).toBeVisible();
    await popup.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page.locator(".board-confirmation-scrim:popover-open")).toHaveCount(0);
    await previewContents(app, firstId, "document.querySelector('a').click()");
    await pollPreviewContents(app, firstId, "location.pathname").toBe("/escape.html");
    await previewContents(app, firstId, 'history.replaceState(null, "", "/document.html")');
    await pollPreviewContents(
      app,
      firstId,
      "[location.pathname, document.body.textContent.trim()]",
    ).toEqual(["/document.html", "Navigated"]);

    await pill(2).click();
    await expect(dialog).toBeVisible();
    // Record native attachment synchronously so a snapshot arriving between
    // Playwright calls cannot hide a brief live view above the stepper.
    await app.evaluate(({ BrowserWindow }) => {
      const { contentView } = BrowserWindow.getAllWindows().find(
        (window) => window.webContents.getURL() === "app://bundle/index.html",
      );
      const addChildView = contentView.addChildView;
      const visibleAttachments = [];
      contentView.addChildView = function (view, ...args) {
        const result = addChildView.call(this, view, ...args);
        if (view.getVisible()) visibleAttachments.push(view.webContents?.getURL());
        return result;
      };
      globalThis.finishDecisionPreviewTrace = () => {
        contentView.addChildView = addChildView;
        delete globalThis.finishDecisionPreviewTrace;
        return visibleAttachments;
      };
    });
    await documentPreview.click();
    await expect(documentTiles).toHaveCount(2);
    const reopenedId = await documentTiles.last().getAttribute("data-preview-id");
    assert.notEqual(reopenedId, firstId);
    // The tile can appear before its document attempts the startup popup.
    await pollPreviewContents(app, reopenedId, "window.attemptedPopup", {
      requireAttached: false,
    }).toBe(true);
    const visibleAttachments = await app.evaluate(() => globalThis.finishDecisionPreviewTrace());
    assert.ok(
      !visibleAttachments.includes(`foom-preview://${reopenedId}/document.html`),
      "The new native preview must never attach visibly while the stepper is open",
    );
    assert.notEqual((await previewViewState(app, reopenedId)).visible, true);
    await expect(documentPreview).toBeFocused();
    await hide.click();
    await expect(dialog).toBeHidden();
    await expect.poll(async () => (await previewViewState(app, reopenedId)).visible).toBe(true);
    await pollPreviewContents(app, reopenedId, "location.pathname").toBe("/document.html");
    await pollPreviewContents(app, firstId, "document.body.textContent.trim()").toBe("Navigated");
    await movePreviewTile(app, page, reopenedId, async (target) => {
      await pollPreviewContents(app, reopenedId, "window.attemptedPopup").toBe(true);
      await expect(target.locator(".board-confirmation-scrim:popover-open")).toHaveCount(0);
    });

    const previousFontSize = await page.evaluate(
      async () => (await window.desktop.setupState()).settings.terminalFontSize,
    );
    await evaluateSettings(page, () => window.desktop.saveSetup({ terminalFontSize: 32 }));
    await expect(parentTile.locator(".xterm-rows")).toHaveCSS("font-size", "32px");
    await resize([900, shortSize[1]]);
    const tileArea = page.locator(".tile-area");
    await expect.poll(() => tileArea.evaluate((area) => area.clientWidth)).toBe(599);
    const tidy = async () => {
      await page.evaluate(() => window.desktop.appMenu.execute("tidy-tiles"));
      await expect(tileArea.locator('[data-empty="true"]')).toHaveCount(0);
    };
    await tidy();
    const originalDocument = page.locator(`[data-preview-id="${firstId}"]`);
    await expect(tileArea.locator("[data-tile]")).toHaveCount(2);
    await expect(parentTile).toBeVisible();
    await expect(originalDocument).toBeVisible();
    const panelPreview = dialog.getByRole("button", {
      name: "Open full-size preview of board-panel.png",
    });
    const openPanelTile = dialog.getByRole("button", {
      name: "Open preview tile for board-panel.png",
    });
    const panelTile = page.locator("[data-preview-id]").filter({ hasText: "board-panel.png" });
    const skip = dialog.getByRole("button", { name: "Skip", exact: true });
    await boardButton(2).click();
    const messageBoard = page.getByRole("region", { name: "Message board" });
    await expect(tileArea).toBeHidden();
    await resize([1264, shortSize[1]]);
    await messageBoard.getByRole("button", { name: / · 2 decisions$/ }).click();
    await skip.click();
    const capture = await panelPreview.getByRole("img").evaluate(async (image) => {
      await image.decode();
      const { width, height } = image.getBoundingClientRect();
      return {
        png: image.src,
        natural: [image.naturalWidth, image.naturalHeight],
        displayed: [width, height],
      };
    });
    assert.ok(capture.png.length <= 2 * 1024 * 1024);
    assert.deepEqual(capture.natural, [580, 380]);
    assert.deepEqual(capture.displayed, capture.natural);
    const decoded = await sharp(Buffer.from(capture.png.split(",")[1], "base64"))
      .ensureAlpha()
      .raw()
      .toBuffer();
    const original = await sharp(path.join(repo, "board-panel.png")).ensureAlpha().raw().toBuffer();
    assert.ok(
      decoded.equals(original),
      "Decision raster must be pixel-identical, without viewer chrome",
    );
    await panelPreview.click();
    const fullPreview = page.getByRole("dialog", { name: "Full-size preview of board-panel.png" });
    await expect(fullPreview).toBeVisible();
    await expect(fullPreview.getByRole("img")).toHaveCSS("width", "580px");
    await page.keyboard.press("Escape");
    await expect(fullPreview).toBeHidden();
    await expect(dialog.getByRole("heading", { name: "Review the screenshot?" })).toBeVisible();
    await expect(panelPreview).toBeFocused();
    await expect(panelTile).toHaveCount(0);
    // Use exact renderer sizes even when the native display clamps the board window.
    const metrics = await page.context().newCDPSession(page);
    const decisionFooter = dialog.locator("footer");
    try {
      for (const height of [1200, 1000, 800]) {
        await metrics.send("Emulation.setDeviceMetricsOverride", {
          width: 1620,
          height,
          deviceScaleFactor: 0,
          mobile: false,
        });
        await expect
          .poll(() => page.evaluate(() => [window.innerWidth, window.innerHeight]))
          .toEqual([1620, height]);
        const bottom = await decisionFooter.evaluate(
          (element) => element.getBoundingClientRect().bottom,
        );
        assert.ok(
          bottom <= height,
          `Decision footer ends at ${bottom}px in a ${height}px viewport`,
        );
        for (const button of await decisionFooter.getByRole("button").all()) {
          await expect(button).toBeInViewport({ ratio: 1 });
        }
      }
      assert.ok(
        await dialog
          .locator(".decisions-body")
          .evaluate((body) => body.scrollHeight > body.clientHeight),
        "The decision body can scroll at 800px",
      );
      if (captureReview) {
        await metrics.send("Emulation.setDeviceMetricsOverride", {
          width: 1440,
          height: 1000,
          deviceScaleFactor: 0,
          mobile: false,
        });
        await panelPreview.blur();
        for (const base of ["light", "dark"]) {
          await theme(base);
          await panelPreview.scrollIntoViewIfNeeded();
          await page.screenshot({ path: evidencePath(`decisions-1364/panel-${base}.png`) });
        }
      }
    } finally {
      await metrics.send("Emulation.clearDeviceMetricsOverride");
      await metrics.detach();
    }
    await app.evaluate(({ BrowserWindow }) => {
      const { webContents } = BrowserWindow.getAllWindows().find(
        (window) => window.webContents.getURL() === "app://bundle/index.html",
      );
      const send = webContents.send;
      webContents.send = function (channel, ...args) {
        if (channel !== "preview:place") return send.call(this, channel, ...args);
        // Drop this request as if the renderer reloaded before it could acknowledge.
        webContents.send = send;
        globalThis.unplacedDecisionId = args[1];
      };
    });
    assert.equal(
      await page.evaluate(
        (post) => window.desktop.messageBoard.openPreview({ post, index: 1 }),
        previewPost,
      ),
      false,
    );
    const unplacedId = await app.evaluate(() => {
      const id = globalThis.unplacedDecisionId;
      delete globalThis.unplacedDecisionId;
      return id;
    });
    assert.ok(unplacedId);
    assert.equal(
      await page.evaluate(
        async (id) =>
          (await window.desktop.sidebarInventory()).previews.some((preview) => preview.id === id),
        unplacedId,
      ),
      false,
    );
    assert.equal((await previewViewState(app, unplacedId)).contentsId, undefined);
    await openPanelTile.click();
    await expect(panelTile).toHaveCount(1);
    await expect(originalDocument).toHaveCount(1);
    await hide.click();
    await messageBoard.getByRole("button", { name: "Close board" }).click();
    await expect.poll(() => tileArea.evaluate((area) => area.clientWidth)).toBe(963);
    await expect(originalDocument).toBeVisible();
    const tileColumns = () =>
      Promise.all(
        [parentTile, originalDocument, panelTile].map((tile) =>
          tile.evaluate((element) => [element.style.left, element.style.width]),
        ),
      );
    const boardColumns = await tileColumns();
    const panelId = await panelTile.getAttribute("data-preview-id");
    await pollPreviewContents(app, panelId, 'document.querySelector("img")?.naturalWidth').toBe(
      580,
    );
    await movePreviewTile(app, page, panelId, async (source) => {
      const [destination] = await source.evaluate(() => window.desktop.windows.moves.list());
      await pill(2).click();
      await expect(dialog).toBeVisible();
      await assert.rejects(
        source.evaluate(
          ({ id, target }) => window.desktop.windows.moves.move({ kind: "preview", id }, target),
          { id: panelId, target: destination.id },
        ),
      );
      await expect(source.locator(`[data-preview-id="${panelId}"]`)).toBeVisible();
      await expect(panelTile).toHaveCount(0);
      await hide.click();
    });
    await tidy();

    await pill(2).click();
    await openPanelTile.click();
    await expect(panelTile).toHaveCount(1);
    await hide.click();
    await expect(originalDocument).toBeVisible();
    await expect.poll(tileColumns).toEqual(boardColumns);
    await panelTile.getByRole("button", { name: "Close", exact: true }).click();
    await originalDocument.getByRole("button", { name: "Close", exact: true }).click();
    await expect(documentTiles).toHaveCount(0);
    await evaluateSettings(
      page,
      (terminalFontSize) => window.desktop.saveSetup({ terminalFontSize }),
      previousFontSize,
    );
    await resize(shortSize);

    await control("board_resolve", {
      thread: previewThread,
      post: previewPost,
      idempotencyKey: "preview-regressions-withdraw",
    });
    await expect(pill(2)).toHaveCount(0);

    await sharp({ create: { width: 2000, height: 140, channels: 3, background: "#362357" } })
      .png()
      .toFile(path.join(repo, "wide-panel.png"));
    const wide = await control("board_post", {
      to: [repositoryId],
      title: "Wide panel review",
      kind: "question",
      text: "Review the wide panel",
      idempotencyKey: "wide-panel-review",
      questions: [
        { title: "Review the wide panel?", options, preview: { path: "wide-panel.png" } },
      ],
    });
    assert.equal(wide.status, "succeeded");
    const widePost = (await control("board_read", { thread: wide.resultId })).posts[0].id;
    await pill(1).click();
    const wideOpen = dialog.getByRole("button", {
      name: "Open full-size preview of wide-panel.png",
    });
    await wideOpen.click();
    const widePreview = page.getByRole("dialog", { name: "Full-size preview of wide-panel.png" });
    const wideImage = widePreview.getByRole("img");
    await expect(wideImage).toHaveCSS("width", "2000px");
    const pan = await wideImage.evaluate((image) => {
      const viewport = image.parentElement;
      const max = viewport.scrollWidth - viewport.clientWidth;
      viewport.scrollLeft = max;
      return { left: viewport.scrollLeft, max };
    });
    assert.ok(pan.max > 0);
    assert.equal(pan.left, pan.max);
    const closeWide = widePreview.getByRole("button", { name: "Close full-size preview" });
    await expect(closeWide).toBeInViewport({ ratio: 1 });
    assert.equal(
      await closeWide.evaluate((button) => {
        const { x, y, width, height } = button.getBoundingClientRect();
        return document.elementFromPoint(x + width / 2, y + height / 2) === button;
      }),
      true,
    );
    await closeWide.click();
    await expect(wideOpen).toBeFocused();
    await wideOpen.click();
    await expect(closeWide).toBeFocused();
    assert.equal(
      (
        await control("board_resolve", {
          thread: wide.resultId,
          post: widePost,
          idempotencyKey: "wide-panel-withdraw",
        })
      ).status,
      "succeeded",
    );
    await expect(widePreview).toHaveCount(0);
    await expect(wideOpen).toHaveCount(0);
    await expect(dialog.getByText("Withdrawn", { exact: true })).toBeVisible();
    await expect(hide).toBeFocused();
    await hide.click();
    await expect(pill(1)).toHaveCount(0);

    const posted = await control("board_post", {
      to: [repositoryId],
      title: "Approvals review",
      kind: "question",
      text: "Three decisions from the orchestrator",
      idempotencyKey: "decisions-first",
      questions: [
        {
          title: "Approve the approval queue screenshots?",
          detail: "The draft includes both Eclipse themes.",
          options,
          preview: { path: "shots.html" },
          subject,
        },
        { title: "Ship the site update?", options, preview: { path: "outside.html" } },
        {
          title: "How should I handle the draft?",
          options,
          preview: { path: "board-comparison.png" },
        },
      ],
    });
    assert.equal(posted.status, "succeeded");
    const thread = posted.resultId;
    const board = () => control("board_read", { thread });
    await expect
      .poll(async () => (await board()).posts[0].decisions[0].status, {
        timeout: deadline(20000),
      })
      .toBe("open");
    const post = (await board()).posts[0].id;
    await verifyFooter(3);
    await page.getByRole("button", { name: "Collapse sidebar", exact: true }).click();
    await expect(page.locator(".rail-needs")).toHaveText("1 need you");
    await page.getByRole("button", { name: "Expand sidebar", exact: true }).click();
    const screenshot = (name, base) =>
      page.screenshot({ path: evidencePath(`decisions-1297/${name}-${base}.png`) });
    const checkBadgeAlignment = async () => {
      const parts = await dialog.locator(".decision-badge").evaluate((badge) =>
        Array.from(badge.children, (element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          return [range.getBoundingClientRect().top, getComputedStyle(element).font];
        }),
      );
      assert.deepEqual(parts[0], parts[1]);
    };
    await parentRow.locator(":scope > .board-row").click();
    await expect(parentRow).toContainText("3 decisions");
    for (const base of ["light", "dark"]) {
      await theme(base);
      await expect(pill(3)).toBeVisible();
      const colors = await pill(3).evaluate((button) => {
        button.blur();
        const reference = document.createElement("span");
        reference.style.borderColor = "var(--attention)";
        reference.style.boxShadow =
          "0 0 0 3px color-mix(in srgb, var(--attention) 20%, transparent)";
        button.after(reference);
        const expected = getComputedStyle(reference);
        const actual = getComputedStyle(button);
        const result = {
          actual: [actual.borderTopColor, actual.boxShadow],
          expected: [expected.borderTopColor, expected.boxShadow],
        };
        reference.remove();
        return result;
      });
      assert.deepEqual(
        colors.actual,
        colors.expected,
        `${base} pill uses the amber border and halo`,
      );
      await expect(pill(3)).not.toBeFocused();
      await screenshot("pill", base);
      if (base === "light") {
        // Exercise the missing-surface path against the known pixel below.
        await app.evaluate(({ app }) => {
          globalThis.refusedDecisionCopies = 0;
          app.once("browser-window-created", (_event, window) => {
            const contents = window.webContents;
            if (!contents.isOffscreen()) return;
            const capture = contents.capturePage;
            contents.capturePage = () => {
              globalThis.refusedDecisionCopies++;
              if (globalThis.refusedDecisionCopies === 3) contents.capturePage = capture;
              return Promise.reject(new Error("Current display surface not available for capture"));
            };
          });
        });
      }
      await pill(3).click();
      await expect(pill(3)).toBeHidden();
      await expect(
        dialog.getByRole("heading", { name: "Approve the approval queue screenshots?" }),
      ).toBeVisible();
      await expect(dialog.getByText("Checks passed", { exact: true })).toBeVisible();
      await checkBadgeAlignment();
      const radios = await dialog.locator(".decision-options").evaluate((options) =>
        Array.from(
          options.querySelectorAll('input[type="radio"]:not(:checked), .decision-other-radio'),
          (element) => {
            const { x, y, width, height } = element.getBoundingClientRect();
            const row = element.closest(".decision-option").getBoundingClientRect();
            const style = getComputedStyle(element);
            return [
              x - row.x,
              y + height / 2 - row.y - row.height / 2,
              width,
              height,
              style.borderTopColor,
              style.opacity,
            ];
          },
        ),
      );
      for (const radio of radios) {
        assert.deepEqual(radio, radios[0]);
        assert.equal(radio.at(-1), "1");
      }
      if (base === "dark")
        await expect(dialog.getByRole("radio", { name: /Approve screenshots/ })).toBeChecked();
      const preview = dialog.getByRole("img", { name: "Preview of shots.html" });
      await expect(preview).toBeVisible();
      const rgb = await preview.evaluate(async (image) => {
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(image, 0, 0);
        return Array.from(ctx.getImageData(canvas.width - 2, canvas.height - 2, 1, 1).data);
      });
      assert.deepEqual(
        rgb,
        [38, 70, 120, 255],
        "Contained HTML stayed on the original page with JavaScript disabled",
      );
      if (base === "light")
        assert.equal(await app.evaluate(() => globalThis.refusedDecisionCopies), 3);
      await expect(dialog.locator("iframe, webview, a")).toHaveCount(0);
      await screenshot("preview", base);
      await dialog.getByRole("radio", { name: /Approve screenshots/ }).check();
      await dialog.getByRole("button", { name: "Next" }).click();
      await expect(dialog.getByText("Preview unavailable", { exact: true })).toBeVisible();
      await expect(dialog.getByRole("button", { name: /Open full-size preview/ })).toHaveCount(0);
      assert.equal(
        await page.evaluate(
          (post) => window.desktop.messageBoard.openPreview({ post, index: 1 }),
          post,
        ),
        false,
      );
      await assert.rejects(
        page.evaluate(
          (post) => window.desktop.messageBoard.openPreview({ post, index: 1, path: "shots.html" }),
          post,
        ),
      );
      await dialog.getByRole("button", { name: "Skip" }).click();
      await resize(base === "light" ? defaultSize : shortSize);
      const open = dialog.getByRole("button", {
        name: "Open full-size preview of board-comparison.png",
      });
      await expect(open).toBeVisible();
      const inline = open.getByRole("img");
      const dimensions = await inline.evaluate(async (image) => {
        await image.decode();
        const { width, height } = image.getBoundingClientRect();
        const body = image.closest(".decisions-body");
        const style = getComputedStyle(body);
        const contentWidth =
          body.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        const canvas = document.createElement("canvas");
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const context = canvas.getContext("2d");
        context.drawImage(image, 0, 0);
        const sample = (x) =>
          context.getImageData(Math.floor(canvas.width * x), Math.floor(canvas.height * 0.75), 1, 1)
            .data[0];
        return {
          width,
          height,
          contentWidth,
          viewportHeight: window.innerHeight,
          naturalWidth: canvas.width,
          naturalHeight: canvas.height,
          contrast: sample(0.58) - sample(0.08),
        };
      });
      const other = dialog.getByLabel("Other answer");
      await other.scrollIntoViewIfNeeded();
      await other.fill("Keep it in draft for now");
      await expect(other).toBeInViewport({ ratio: 1 });
      if (captureReview) {
        await dialog.locator(".decisions-body").evaluate((body) => {
          body.scrollTop = 0;
        });
        await page.screenshot({ path: evidencePath(`review-1394/dialog-${base}.png`) });
      }
      assert.equal(dimensions.width, Math.min(dimensions.naturalWidth, dimensions.contentWidth));
      if (base === "dark") assert.ok(dimensions.viewportHeight <= shortSize[1]);
      const scale = dimensions.width / dimensions.naturalWidth;
      assert.ok(Math.abs(dimensions.height - dimensions.naturalHeight * scale) <= 1);
      assert.ok(
        dimensions.contrast >= 150,
        `Expected both screenshot panels: ${JSON.stringify(dimensions)}`,
      );
      await inline.scrollIntoViewIfNeeded();
      await expect(inline).toBeInViewport({ ratio: 0.99 });
      for (const name of ["Hide", "Back", "Skip", "Next"]) {
        await expect(dialog.getByRole("button", { name, exact: true })).toBeInViewport({
          ratio: 1,
        });
      }
      if (base === "dark") {
        await dialog.getByRole("button", { name: "Hide", exact: true }).focus();
        await page.keyboard.press("Tab");
        await expect(open).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(
          page.getByRole("dialog", { name: "Full-size preview of board-comparison.png" }),
        ).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(open).toBeFocused();
      }
      const openTile = dialog.getByRole("button", {
        name: "Open preview tile for board-comparison.png",
      });
      await openTile.click();
      const tile = page.locator("[data-preview-id]").filter({ hasText: "board-comparison.png" });
      await expect(tile).toHaveCount(1);
      await expect(openTile).toBeFocused();
      await expect(dialog.getByText("3 / 3")).toBeVisible();
      await expect(dialog.getByLabel("Other answer")).toHaveValue("Keep it in draft for now");
      await dialog.getByRole("button", { name: "Hide", exact: true }).click();
      await expect(dialog).toBeHidden();
      await resize(shortSize);
      await tile.getByRole("button", { name: "Maximize tile" }).click();
      await expect(tile.getByRole("button", { name: "Restore tile" })).toBeVisible();
      await tile.evaluate((element) =>
        Promise.all(element.getAnimations().map((animation) => animation.finished)),
      );
      const id = await tile.getAttribute("data-preview-id");
      await pollPreviewContents(app, id, 'document.querySelector("img")?.naturalWidth').toBe(1740);
      await pollPreviewContents(app, id, 'document.querySelector("img")?.naturalHeight').toBe(880);
      await pollPreviewContents(app, id, "window.innerWidth").toBeGreaterThanOrEqual(900);
      if (captureNative) {
        const handle = await app.evaluate(({ BrowserWindow }) => {
          const window = BrowserWindow.getAllWindows().find(
            (window) => window.webContents.getURL() === "app://bundle/index.html",
          );
          return window.getNativeWindowHandle().readUInt32LE();
        });
        require("node:child_process").execFileSync("import", [
          "-window",
          String(handle),
          evidencePath(`review-1394/tile-${base}.png`),
        ]);
      }
      await tile.getByRole("button", { name: "Close", exact: true }).click();
      await expect(tile).toHaveCount(0);
      await pill(3).click();
      await expect(dialog.getByText("3 / 3")).toBeVisible();
      await expect(dialog.getByLabel("Other answer")).toHaveValue("Keep it in draft for now");
      await dialog.getByRole("button", { name: "Next" }).click();
      await expect(dialog.getByText("Skipped · stays open")).toBeVisible();
      await expect(dialog.getByText("Keep it in draft for now")).toBeVisible();
      await screenshot("review", base);
      if (base === "light") {
        await dialog
          .getByRole("button", { name: "Change Approve the approval queue screenshots?" })
          .click();
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
      }
    }
    const cursor = (await control("wait_for", { ids: [], timeoutMs: 0 })).board.event;
    const wait = control("wait_for", { ids: [], boardAfter: cursor, timeoutMs: 20000 });
    await dialog.getByRole("button", { name: "Submit 2 answers" }).click();
    await expect(dialog).toBeHidden();
    assert.equal((await wait).board.changed, true);
    const after = await board();
    assert.equal(after.posts.at(-1).author, "human");
    assert.deepEqual(after.posts.at(-1).answers, [
      { post, index: 0, option: "approve", subject },
      { post, index: 2, other: "Keep it in draft for now" },
    ]);
    const spoofed = await directCall(parent.controlToken, "board_post", {
      thread,
      kind: "answer",
      text: "forged",
      answers: after.posts.at(-1).answers,
      idempotencyKey: "spoof",
    });
    assert.equal(spoofed.status, 400);

    await verifyFooter(1);
    await pill(1).click();
    await expect(dialog.getByRole("heading", { name: "Ship the site update?" })).toBeVisible();
    assert.equal(
      (await control("board_resolve", { thread, post, idempotencyKey: "withdraw" })).status,
      "succeeded",
    );
    await expect(dialog.getByText("Withdrawn", { exact: true })).toBeVisible();
    await expect(dialog.locator("s")).toHaveText("Ship the site update?");
    await expect(dialog.getByRole("radio").first()).toBeDisabled();
    await dialog.getByRole("button", { name: "Hide" }).click();
    await expect(pill(1)).toHaveCount(0);

    // This PR subject has no preview or tracked checkout to wake an open dialog.
    const decisionNotice = await page.evaluateHandle(() => {
      const notice = { received: false };
      const off = window.desktop.onWorkspaceChange((_localOnly, change) => {
        if (change?.cause === "decisions") {
          notice.received = true;
          off();
        }
      });
      return notice;
    });
    const finishSubject = traceDecisions && (await startSubjectTrace(app, page));
    try {
      assert.equal(
        (
          await control("board_post", {
            thread,
            kind: "question",
            text: "New decision",
            idempotencyKey: "stale-post",
            questions: [{ title: "Approve the current draft head?", options, subject }],
          })
        ).status,
        "succeeded",
      );
      await pill(1).click();
      await dialog.getByRole("radio", { name: /Approve screenshots/ }).check();
      await expect.poll(() => decisionNotice.evaluate((notice) => notice.received)).toBe(true);
    } finally {
      await decisionNotice.dispose();
      if (finishSubject) await finishSubject(context);
    }
    await decisionForge("b".repeat(64));
    await evaluateSettings(page, async () => {
      await window.desktop.saveSetup({ forges: { github: false, gitlab: true } });
      await window.desktop.saveSetup({ forges: { github: true, gitlab: true } });
    });
    await expect(dialog.getByText("Head moved", { exact: true })).toBeVisible({
      timeout: deadline(20000),
    });
    await expect(dialog.getByText("Waiting for a new question", { exact: true })).toBeVisible();
    await expect(dialog.locator(".decision-badge s")).toHaveText("aaaaaaaa");
    await expect(dialog.locator(".decision-badge code")).toContainText("→ bbbbbbbb");
    await checkBadgeAlignment();
    for (const option of await dialog.getByRole("radio").all()) {
      await expect(option).toHaveAttribute("aria-disabled", "true");
      await expect(option).toBeDisabled();
      await expect(option).not.toBeChecked();
    }
    await expect(dialog.getByLabel("Other answer")).toHaveAttribute("aria-disabled", "true");
    await expect(dialog.getByRole("button", { name: "Next" })).toBeDisabled();
    const stale = (await board()).posts.at(-1).decisions[0];
    assert.equal(stale.status, "stale");
    assert.equal(stale.movedHead, "b".repeat(64));
    for (const base of ["light", "dark"]) {
      await theme(base);
      await screenshot("stale", base);
    }
    await dialog.getByRole("button", { name: "Hide" }).click();
    await expect(pill(1)).toHaveCount(0);
    await expect(boardButton(0)).toHaveText("Board");
    await expect(summary).toContainText("0 need you");
    for (let batch = 0; batch < 3; batch++) {
      assert.equal(
        (
          await control("board_post", {
            thread,
            kind: "question",
            text: "More decisions",
            idempotencyKey: `footer-decisions-${batch}`,
            questions: Array.from({ length: 4 }, (_, index) => ({
              title: `Question ${batch * 4 + index + 1}`,
              options,
            })),
          })
        ).status,
        "succeeded",
      );
    }
    await verifyFooter(12);
    await parentRow.locator(":scope > .board-row").click();
    await footer.screenshot({ path: evidencePath("decisions-1297/footer-12.png") });
    const parentBoard = parentRow.locator(":scope > .board-row");
    await expect(parentBoard).not.toHaveAttribute("data-state", "needs_input");
    await page.evaluate((id) => window.desktop.input(id, "?"), parentId);
    await expect(parentBoard).toHaveAttribute("data-state", "needs_input");
    await expect(summary).toContainText("1 need you");
    await expect(boardButton(12)).toBeVisible();

    const askAt = async (headSha, key) => {
      assert.equal(
        (
          await control("board_post", {
            thread,
            kind: "question",
            text: key,
            idempotencyKey: key,
            questions: [
              { title: "Confirm the current revision?", options, subject: { ...subject, headSha } },
            ],
          })
        ).status,
        "succeeded",
      );
    };
    const latestDecision = async () => (await board()).posts.at(-1).decisions[0].status;
    await askAt("b".repeat(64), "warm-subject");
    await expect.poll(latestDecision, { timeout: deadline(20000) }).toBe("open");
    await decisionForge("c".repeat(64));
    await askAt("c".repeat(64), "fresh-subject");
    await expect.poll(latestDecision, { timeout: deadline(20000) }).toBe("open");
    await expect(summary).toContainText("1 need you");
    return;
  }

  if (phase === "wake") {
    const tree = await call(parent.controlToken, "create_worktree", {
      idempotencyKey: "wake-tree",
      branch: "child-wake",
    });
    const launched = await call(parent.controlToken, "launch", {
      idempotencyKey: "wake-child",
      worktreeId: tree.body.result.resultId,
      agent: "claude",
      prompt: "fixture",
    });
    assert.equal(launched.body.result.status, "succeeded");
    await expect.poll(() => existsSync(`${credentials}.child-wake`)).toBe(true);
    const child = await read("child-wake");
    const settings = await openSettingsScreen(page, "general");
    const toggle = settings.getByRole("checkbox", {
      name: "Wake idle orchestrators on child events",
    });
    await expect(toggle).not.toBeChecked();
    await toggle.check();
    for (const base of ["light", "dark"]) {
      await evaluateSettings(
        page,
        (base) => window.desktop.saveSetup({ interfaceTheme: `eclipse-${base}` }),
        base,
      );
      await expect
        .poll(() => settings.evaluate(() => document.documentElement.style.colorScheme))
        .toBe(base);
      await toggle.evaluate((node) => node.parentElement.scrollIntoView({ block: "start" }));
      await settings
        .getByRole("region", { name: "Settings" })
        .screenshot({ path: evidencePath(`548/wake-settings-${base}.png`) });
    }
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => window.desktop.setupState())).settings.wakeOrchestrator,
      )
      .toBe(true);
    await closeSettingsScreen(settings);
    let report = 0;
    const handoff = () =>
      call(child.controlToken, "handoff", {
        status: "done",
        summary: "Untrusted report text must never be typed",
        idempotencyKey: `wake-report-${++report}`,
      });
    const mode = async (text, expected) => {
      await page.evaluate(({ parentId, text }) => window.desktop.input(parentId, text), {
        parentId,
        text,
      });
      await expect
        .poll(async () => {
          try {
            return JSON.parse(await readFile(`${credentials}.wake-ready`, "utf8")).mode;
          } catch {
            return "";
          }
        })
        .toBe(expected);
      await expect
        .poll(
          async () =>
            (await page.evaluate(() => window.desktop.workspace())).terminals.find(
              (row) => row.id === parentId,
            )?.execution?.phase,
        )
        .toBe("idle");
    };
    await mode("P", "permission");
    await handoff();
    // Two retry periods establish that the visible menu receives no bytes.
    await new Promise((resolve) => setTimeout(resolve, 4500));
    assert.equal(existsSync(`${credentials}.wake-cancels`), false);
    assert.equal(existsSync(`${credentials}.wake-lines`), false);
    await mode("L", "lost-working");
    await new Promise((resolve) => setTimeout(resolve, 2500));
    assert.equal(existsSync(`${credentials}.wake-cancels`), false);
    assert.equal(existsSync(`${credentials}.wake-lines`), false);
    await mode("R", "race");
    await expect.poll(() => existsSync(`${credentials}.wake-denied`)).toBe(true);
    assert.equal(existsSync(`${credentials}.wake-approved`), false);
    assert.equal(existsSync(`${credentials}.wake-lines`), false);
    // A fresh human grant drops the old queue/cooldown rather than replaying it.
    await page.evaluate(
      (id) => window.desktop.sidebarCommand({ kind: "revoke-orchestrator", id }),
      parentId,
    );
    const granting = page.evaluate(
      (id) => window.desktop.sidebarCommand({ kind: "make-orchestrator", id }),
      parentId,
    );
    const grantPage = await confirmationPage(app, /^Make .+ the Foom orchestrator\?$/);
    await grantPage.getByRole("button", { name: "Make orchestrator", exact: true }).click();
    await granting;
    await new Promise((resolve) => setTimeout(resolve, 3000));
    assert.equal(existsSync(`${credentials}.wake-lines`), false);
    const nextReport = await handoff();
    assert.equal(nextReport.status, 200, JSON.stringify(nextReport.body));
    await mode("I", "idle");
    await expect.poll(() => existsSync(`${credentials}.wake-lines`)).toBe(true);
    const delivered = JSON.parse(await readFile(`${credentials}.wake-lines`, "utf8"));
    assert.equal(delivered.wakes, 1);
    assert.equal(
      delivered.text,
      "Foom: child events for child-wake. Call wait_for and read_handoff.\r",
    );
    assert.equal(existsSync(`${credentials}.wake-approved`), false);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    assert.equal(JSON.parse(await readFile(`${credentials}.wake-lines`, "utf8")).wakes, 1);
    return;
  }

  if (phase === "agy-prompt") {
    const tree = await call(parent.controlToken, "create_worktree", {
      idempotencyKey: "agy-help-tree",
      branch: "child-agy-help",
    });
    assert.equal(tree.body.result.status, "succeeded", JSON.stringify(tree.body));
    const launched = await call(parent.controlToken, "launch", {
      idempotencyKey: "agy-help-launch",
      worktreeId: tree.body.result.resultId,
      agent: "agy",
      prompt: "Summarize the README",
    });
    assert.equal(launched.body.result.status, "succeeded", JSON.stringify(launched.body));
    await expect.poll(() => existsSync(`${credentials}.child-agy-help`)).toBe(true);
    const child = await read("child-agy-help");
    const index = child.args.indexOf("--prompt-interactive");
    assert.ok(index >= 0);
    assert.ok(child.args[index + 1].includes("Summarize the README"));
    return;
  }

  if (phase === "pressure") {
    const tree = await call(parent.controlToken, "create_worktree", {
      idempotencyKey: "pressure-tree",
      branch: "pressure-child",
    });
    assert.equal(tree.body.result.status, "succeeded");
    const request = {
      idempotencyKey: "pressure-launch",
      worktreeId: tree.body.result.resultId,
      agent: "claude",
    };
    const busy = await call(parent.controlToken, "launch", request);
    assert.equal(busy.body.result.reason, "host_busy", JSON.stringify(busy.body));
    assert.equal(busy.body.result.status, "failed");
    assert.deepEqual(busy.body.result.pressure, {
      measured: true,
      loadPerCore: 1,
      memoryAvailable: 8 * 1024 ** 3,
      memoryTotal: 16 * 1024 ** 3,
      sessions: 1,
      reservations: 0,
      budget: 4,
    });
    assert.deepEqual((await call(parent.controlToken, "launch", request)).body, busy.body);
    const worktree = path.join(root, "human-pressure");
    git("worktree", "add", "-b", "human-pressure", worktree);
    // Use main's canonical checkout path, including macOS /var aliases.
    const humanWorktree = await page.evaluate(
      async (repository) =>
        (await window.desktop.worktrees(repository)).find(
          (tree) => tree.branch === "human-pressure",
        )?.path,
      repository,
    );
    assert.ok(humanWorktree);
    await page.evaluate(
      ({ repository, worktree }) =>
        window.desktop.sidebarCommand({ kind: "launch", repository, worktree, run: "claude" }),
      { repository, worktree: humanWorktree },
    );
    await expect
      .poll(() => existsSync(`${credentials}.human-pressure`), { timeout: deadline(15000) })
      .toBe(true);
    const rows = await page.evaluate(() => window.desktop.workspace());
    assert.equal(rows.terminals.filter((row) => row.kind === "agent" && !row.exited).length, 2);
    return;
  }

  if (phase === "board") {
    const site = path.join(root, "site");
    await mkdir(site);
    isolatedGit(["init", "-q", "-b", "main"], { cwd: site });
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
      { cwd: site },
    );
    const sitePickerPath = path.join(root, "site-picker");
    await symlink(site, sitePickerPath, "dir");
    await app.evaluate(({ dialog }, directory) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] });
    }, sitePickerPath);
    const sitePath = await page.evaluate(async () => (await window.desktop.addRepository()).path);
    await page.evaluate(
      (repository) =>
        window.desktop.sidebarCommand({
          kind: "launch",
          repository,
          worktree: repository,
          run: "claude",
        }),
      sitePath,
    );
    await expect
      .poll(() => existsSync(`${credentials}.site`), { timeout: deadline(15000) })
      .toBe(true);
    const siteAgent = await read("site");
    const siteIdentity = await directCall(siteAgent.controlToken, "whoami");
    const siteId = siteIdentity.body.result.terminalId;
    assert.equal((await directCall(siteAgent.controlToken, "board_threads")).status, 403);
    await page
      .locator(".session-entry")
      .filter({ has: page.locator(`[data-drag-session="${siteId}"]`) })
      .locator(":scope > .board-row")
      .getByRole("button", { name: /^Actions for/ })
      .click();
    await page.getByRole("menuitem", { name: "Make orchestrator…" }).click();
    const siteGrant = await confirmationPage(app, "Make Claude Code the Foom orchestrator?");
    await siteGrant.getByRole("button", { name: "Make orchestrator", exact: true }).click();
    await expect
      .poll(async () => (await directCall(siteAgent.controlToken, "whoami")).body.result?.role)
      .toBe("orchestrator");
    const repositories = (await directCall(parent.controlToken, "board_threads")).body.result
      .repositories;
    const siteRepository = repositories.find((repo) => repo.name === "site").id;
    const request = {
      to: [siteRepository],
      title: "Stable nightly release",
      kind: "request",
      text: "Can the site use the existing nightly URL and release metadata?",
      links: ["#973"],
      idempotencyKey: "board-request",
    };
    const created = (await directCall(parent.controlToken, "board_post", request)).body.result;
    assert.equal(created.status, "succeeded");
    const thread = created.resultId;
    const received = (await directCall(siteAgent.controlToken, "board_read", { thread })).body
      .result;
    assert.equal(received.untrusted, true);
    assert.equal(received.posts.length, 1);
    assert.equal(received.posts[0].author, `orchestrator:${whoami.body.result.repository}`);
    const decision = await directCall(siteAgent.controlToken, "board_post", {
      thread,
      kind: "decision-needed",
      text: "The existing URL is stable. May I start updating the site and capture new screenshots?",
      idempotencyKey: "board-decision",
    });
    assert.equal(decision.body.result.status, "succeeded");
    const denied = await directCall(parent.controlToken, "board_post", {
      thread,
      kind: "answer",
      text: "spoof",
      author: "human",
      idempotencyKey: "spoof",
    });
    assert.equal(denied.status, 400);
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows().find(
        (window) => window.webContents.getURL() === "app://bundle/index.html",
      );
      if (!window) throw new Error("Missing board window");
      window.setContentSize(1280, 900);
    });
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(1280);
    await page.getByRole("button", { name: "Open message board" }).click();
    const panel = page.getByRole("region", { name: "Message board", exact: true });
    await expect(panel.getByRole("button", { name: /Stable nightly release/ })).toContainText(
      "Decision needed",
    );
    for (const base of ["light", "dark"]) {
      await evaluateSettings(
        page,
        (base) => window.desktop.saveSetup({ interfaceTheme: `eclipse-${base}` }),
        base,
      );
      await expect
        .poll(() => page.evaluate(() => document.documentElement.style.colorScheme))
        .toBe(base);
      await panel.screenshot({ path: evidencePath(`message-board-973/list-${base}.png`) });
    }
    await panel.getByRole("button", { name: /Stable nightly release/ }).click();
    await expect(panel.getByText("The existing URL is stable.", { exact: false })).toBeVisible();
    for (const base of ["light", "dark"]) {
      await evaluateSettings(
        page,
        (base) => window.desktop.saveSetup({ interfaceTheme: `eclipse-${base}` }),
        base,
      );
      await expect
        .poll(() => page.evaluate(() => document.documentElement.style.colorScheme))
        .toBe(base);
      await panel.getByLabel("Reply", { exact: true }).fill("");
      await panel.screenshot({ path: evidencePath(`message-board-973/thread-${base}.png`) });
      await panel
        .getByLabel("Reply", { exact: true })
        .fill("Use the existing artifacts. Hold implementation until I approve it.");
      await panel.screenshot({ path: evidencePath(`message-board-973/reply-${base}.png`) });
      await assertAccessible(page);
    }
    await panel.getByRole("button", { name: "Post reply" }).click();
    await expect(
      panel
        .locator(".message-thread ol")
        .getByText("Use the existing artifacts. Hold implementation until I approve it.", {
          exact: true,
        }),
    ).toBeVisible();
    const human = (await directCall(parent.controlToken, "board_read", { thread })).body.result;
    assert.equal(human.posts.at(-1).author, "human");
    const asked = await directCall(siteAgent.controlToken, "board_post", {
      thread,
      kind: "question",
      text: "Confirm the rollout",
      idempotencyKey: "site-question",
      questions: [
        {
          title: "Use the nightly build?",
          options: [
            { id: "go", label: "Use it" },
            { id: "wait", label: "Wait" },
          ],
        },
      ],
    });
    assert.equal(asked.body.result.status, "succeeded");
    const resolve = await directCall(parent.controlToken, "board_resolve", {
      thread,
      idempotencyKey: "foreign-resolve",
    });
    assert.equal(resolve.body.result.status, "failed");
    assert.equal(resolve.body.result.reason, "refused");
    const stillOpen = (await directCall(siteAgent.controlToken, "board_read", { thread })).body
      .result;
    assert.equal(stillOpen.posts.at(-1).decisions[0].status, "open");
    await panel.getByRole("button", { name: "Mark resolved" }).click();
    await expect(
      panel.locator(".message-thread > header").getByText("Resolved", { exact: true }),
    ).toBeVisible();
    await expect(panel.getByRole("button", { name: "Mark resolved" })).toBeDisabled();
    assert.equal(
      (await directCall(siteAgent.controlToken, "board_read", { thread })).body.result.thread.state,
      "resolved",
    );
    await panel.getByRole("button", { name: "Close board" }).click();
    return;
  }

  const connection = async (id) =>
    (await page.evaluate(() => window.desktop.workspace())).terminals.find((row) => row.id === id)
      ?.mcpConnection;
  const connect = async (client) => {
    const response = await fetch(client.controlUrl.replace("/control/v1", "/mcp"), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${client.controlToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "fixture", version: "1" },
        },
      }),
    });
    assert.equal(response.status, 200);
    await response.json();
  };
  if (phase === "attachment") {
    if (!cliOnly) {
      // The fake client never calls MCP. CLI traffic cannot prove attachment.
      assert.equal(await connection(parentId), "connecting");
      assert.deepEqual(
        await app.evaluate(() => globalThis.attachmentTimers.map(({ delay }) => delay)),
        [30_000],
      );
      await app.evaluate(() => globalThis.attachmentTimers.pop().fire());
      await expect
        .poll(() => connection(parentId), { timeout: deadline(35000) })
        .toBe("not-connected");
      await parentRow
        .locator(":scope > .board-row")
        .getByRole("button", { name: /^Actions for/ })
        .click();
      await expect(page.getByText("Not connected", { exact: true })).toBeVisible();
      await expect(page.getByText("Not connected", { exact: true })).toHaveAttribute(
        "data-tone",
        "failed",
      );
      await connect(parent);
      await expect.poll(() => connection(parentId)).toBe("connected");
      await expect(page.getByText("Connected", { exact: true })).toHaveAttribute(
        "data-tone",
        "neutral",
      );
      await page.keyboard.press("Escape");
    } else {
      assert.equal(await connection(parentId), undefined);
    }
  }

  if (phase !== "attachment") {
    if (phase === "children") {
      const view = await openSettingsScreen(page, "general");
      const limit = view.getByRole("spinbutton", { name: "Concurrent children per orchestrator" });
      await expect(limit).toHaveValue("4");
      await limit.fill("1");
      await expect
        .poll(
          async () =>
            (await page.evaluate(() => window.desktop.setupState())).settings.concurrentChildren,
        )
        .toBe(1);
      await view.screenshot({
        path: evidencePath(`child-limit-${cliOnly ? "agy" : "claude"}.png`),
      });
      await assertAccessible(view);
      await closeSettingsScreen(view);
    }
    if (phase === "children")
      await evaluateSettings(page, () =>
        window.desktop.saveSetup({
          agentArguments: {
            claude: [
              "--append-system-prompt",
              "--model=literal-prompt",
              "--system-prompt",
              "--effort=high",
              "--model=old",
              "--effort",
              "low",
              "--verbose",
            ],
            codex: [],
            agy: [],
          },
        }),
      );
    const tree = await call(parent.controlToken, "create_worktree", {
      idempotencyKey: "tree-1",
      branch: "child-one",
    });
    assert.equal(tree.body.result.status, "succeeded");
    assert.deepEqual(
      (
        await call(parent.controlToken, "create_worktree", {
          idempotencyKey: "tree-1",
          branch: "child-one",
        })
      ).body,
      tree.body,
    );
    // Drop one completed launch response to exercise ambiguous delivery without
    // waiting for the full CLI timeout. Operation history must recover success.
    const lostLaunchResponse = cliOnly && phase === "children";
    if (lostLaunchResponse) {
      await app.evaluate(() => {
        const { ServerResponse } = process.getBuiltinModule("http");
        const end = ServerResponse.prototype.end;
        ServerResponse.prototype.end = function (...args) {
          const body = typeof args[0] === "string" ? JSON.parse(args[0]) : undefined;
          if (body?.result?.action === "launch" && body.result.status === "succeeded") {
            ServerResponse.prototype.end = end;
            this.destroy();
            return this;
          }
          return end.apply(this, args);
        };
      });
    }
    const launching = call(parent.controlToken, "launch", {
      idempotencyKey: "launch-1",
      worktreeId: tree.body.result.resultId,
      agent: "claude",
      prompt: "Summarize the README",
      ...(phase === "children" ? { model: "fixture-model", effort: "high" } : {}),
    });
    const launched = await launching;
    assert.equal(launched.status, 200, JSON.stringify(launched.body));
    assert.equal(launched.body.result.status, "succeeded", JSON.stringify(launched.body));
    if (lostLaunchResponse) {
      const file = `${credentials}.response-${requestId}`;
      const lost = JSON.parse(await readFile(file, "utf8"));
      assert.equal(lost.code, 6);
      assert.deepEqual(JSON.parse(lost.stderr), {
        error: "unknown_outcome",
        idempotencyKey: "launch-1",
      });
    }
    const childId = launched.body.result.resultId;
    if (phase === "resume-unsupported") {
      await page.evaluate((id) => window.desktop.input(id, "q"), parentId);
      await expect
        .poll(
          async () =>
            (await page.evaluate(() => window.desktop.workspace())).terminals.find(
              (row) => row.id === parentId,
            )?.exited,
        )
        .toBe(true);
      await parentRow
        .locator(":scope > .board-row")
        .getByRole("button", { name: /^Actions for/ })
        .click();
      await expect(page.getByRole("menuitem", { name: "Close", exact: true })).toBeVisible();
      await expect(page.getByRole("menuitem", { name: "Revoke orchestrator" })).toHaveCount(0);
      return;
    }
    if (["resume", "resume-revoked"].includes(phase)) {
      await expect
        .poll(
          async () =>
            (await page.evaluate(() => window.desktop.workspace())).terminals.find(
              (row) => row.id === parentId,
            )?.conversationId,
        )
        .toBe("saved-1081");
      const oldToken = parent.controlToken;
      await page.evaluate((id) => window.desktop.input(id, "q"), parentId);
      await expect
        .poll(
          async () =>
            (await page.evaluate(() => window.desktop.workspace())).terminals.find(
              (row) => row.id === parentId,
            )?.exited,
        )
        .toBe(true);
      if (phase === "resume") {
        await parentRow.locator(":scope > .board-row").click();
        const parentTile = page.locator('.terminal-tile[data-exited="true"][data-focused="true"]');
        await expect(parentTile.getByRole("button", { name: "Hide", exact: true })).toBeVisible();
        await parentTile.getByRole("button", { name: "Close", exact: true }).click();
        await expect(page.getByRole("alert")).toContainText("Close its 1 child first.");
        await expect(parentTile).toBeVisible();
        await page.getByRole("button", { name: "Dismiss", exact: true }).click();
      }
      const parentActions = parentRow
        .locator(":scope > .board-row")
        .getByRole("button", { name: /^Actions for/ });
      if (phase === "resume-revoked") {
        await parentActions.click();
        await expect(page.getByRole("menuitem", { name: "Revoke orchestrator" })).toBeVisible();
        await page.screenshot({
          path: evidencePath("1081-exited-revoke.png"),
          animations: "disabled",
        });
        await page.getByRole("menuitem", { name: "Revoke orchestrator" }).click();
        await expect
          .poll(
            async () =>
              (await page.evaluate(() => window.desktop.workspace())).terminals.find(
                (row) => row.id === parentId,
              )?.orchestration?.restoreOnResume,
          )
          .toBeUndefined();
        // Revocation can publish before the action finishes and closes the pinned menu.
        await expect(parentActions).toHaveAttribute("aria-expanded", "false");
      }
      await parentActions.click();
      if (phase === "resume-revoked")
        await expect(page.getByRole("menuitem", { name: "Revoke orchestrator" })).toHaveCount(0);
      await page.getByRole("menuitem", { name: /^Resume conversation/ }).click();
      await expect.poll(async () => (await read("app")).controlToken).not.toBe(oldToken);
      Object.assign(parent, await read("app"));
      assert.equal(
        (await directCall(parent.controlToken, "whoami")).body.result.role,
        phase === "resume" ? "orchestrator" : "agent",
      );
      assert.equal((await directCall(oldToken, "whoami")).status, 401);
      assert.equal(
        (await directCall(parent.controlToken, "tail", { id: childId })).status,
        phase === "resume" ? 200 : 403,
      );
      return;
    }

    if (phase === "unread") {
      const parentBoard = parentRow.locator(":scope > .board-row");
      // Launch replies before the renderer handles the background placement.
      // Consume that arrival before selecting the initially hidden parent, or
      // the child can add a column after selection and make split-right add a third.
      const childTile = page.locator(".terminal-tile").filter({
        has: page.locator(".tile-location", { hasText: "child-one" }),
      });
      await expect(childTile).toBeVisible();
      await app.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()
          .find((window) => window.webContents.getURL() === "app://bundle/index.html")
          .focus();
      });
      await parentBoard.click();
      await expect
        .poll(
          async () => (await page.evaluate(() => window.desktop.windows.audio.state())).focusedId,
        )
        .toBe(parentId);
      // Placement now adds narrow columns; arrange a hidden child explicitly.
      await childTile.getByRole("button", { name: "Hide", exact: true }).click();
      await page.evaluate(() => window.desktop.appMenu.execute("tidy-tiles"));
      await expect(childTile).toHaveCount(0);
      const view = await openSettingsScreen(page, "general");
      const reminder = view.getByRole("spinbutton", {
        name: "Unread child reminder (minutes; 0 turns off)",
      });
      await expect(reminder).toHaveValue("5");
      await reminder.fill("1");
      await expect
        .poll(
          async () =>
            (await page.evaluate(() => window.desktop.setupState())).settings.unreadChildMinutes,
        )
        .toBe(1);
      await closeSettingsScreen(view);
      await expect
        .poll(
          async () => (await page.evaluate(() => window.desktop.windows.audio.state())).focusedId,
        )
        .toBe(parentId);
      await page.evaluate((id) => window.desktop.input(id, "w"), parentId);
      await expect(parentBoard).toHaveAttribute("data-state", "working");
      await sizeTileBoard(app, page);
      await page.evaluate(() => window.desktop.appMenu.execute("split-right"));
      await expect(page.locator(".terminal-tile")).toHaveCount(2);
      const childRow = page.locator(`[data-drag-session="${childId}"]`);
      await childRow.click();
      await expect
        .poll(
          async () => (await page.evaluate(() => window.desktop.windows.audio.state())).focusedId,
        )
        .toBe(childId);
      assert.equal(await app.evaluate(() => globalThis.unreadReminderClock.delay()), null);
      const stopped = await call(parent.controlToken, "stop", {
        id: childId,
        idempotencyKey: "unread-stop",
      });
      assert.equal(stopped.body.result.status, "succeeded");
      await expect(childRow).toHaveAttribute("data-exited", "true");
      await expect
        .poll(
          async () => (await page.evaluate(() => window.desktop.windows.audio.state())).focusedId,
        )
        .toBe(childId);
      await expect
        .poll(() => app.evaluate(() => globalThis.unreadReminderClock.delay()))
        .toBe(60_000);
      await expect(parentBoard).toHaveAttribute("data-state", "working");
      assert.equal(await app.evaluate(() => globalThis.unreadReminderClock.advance(59_999)), 0);
      assert.equal(await app.evaluate(() => globalThis.unreadReminderClock.delay()), 1);
      assert.equal(await parentBoard.getAttribute("data-state"), "working");
      const snapshot = await page.evaluate(() => window.desktop.workspace());
      assert.equal(
        snapshot.terminals.find((row) => row.id === parentId)?.state?.state,
        "working",
        "A fresh workspace snapshot still shows the parent working at 59,999 ms",
      );
      assert.equal(await app.evaluate(() => globalThis.unreadReminderClock.advance(1)), 1);
      try {
        await expect(parentBoard).toHaveAttribute("data-state", "needs_input");
      } catch (error) {
        context.diagnostic(
          JSON.stringify(
            await page.evaluate(async () => ({
              audio: await window.desktop.windows.audio.state(),
              terminals: (await window.desktop.workspace()).terminals.map((row) => ({
                id: row.id,
                state: row.state,
                execution: row.execution,
                exited: row.exited,
              })),
            })),
          ),
        );
        throw error;
      }
      await expect(parentBoard.locator(".board-reason")).toHaveText(
        "Child report unread · orchestration:unread",
      );
      await expect(parentBoard).toHaveAccessibleName(/Needs you/);
      const parentTile = page
        .locator(".terminal-tile")
        .filter({ has: page.locator(".tile-attention", { hasText: "Child report unread" }) });
      await expect(parentTile).toHaveAttribute("data-state", "needs_input");
      await expect(parentTile.locator(".board-light")).toHaveAttribute(
        "data-light-state",
        "needs_input",
      );
      await assertAccessible(page);
      await page.screenshot({
        path: evidencePath("unread-child-attention.png"),
        animations: "disabled",
      });
      await parentTile.getByRole("button", { name: "Dismiss incorrect attention flag" }).click();
      await expect(parentBoard).toHaveAttribute("data-state", "working");
      await expect(parentTile).toHaveCount(0);
      await expect(page.getByText("Unable to record feedback. Try again.")).toHaveCount(0);
      return;
    }
    if (phase === "waiting") {
      const parentBoard = parentRow.locator(":scope > .board-row");
      const input = (text) =>
        page.evaluate(({ id, text }) => window.desktop.input(id, text), { id: parentId, text });
      await input("w");
      await expect(parentBoard).toHaveAttribute("data-state", "working");
      await input("i");
      await expect(parentBoard).toHaveAttribute("data-state", "waiting");
      await expect(parentBoard.locator(".board-reason")).toHaveText("Waiting on 1");
      await expect(parentBoard.locator(".board-light")).toHaveAttribute(
        "data-light-state",
        "waiting",
      );
      await expect(parentBoard).toHaveAccessibleName(/Waiting on 1/);
      const waitingColor = await parentBoard
        .locator(".board-light")
        .evaluate((element) => getComputedStyle(element).backgroundColor);
      await input("?");
      await expect(parentBoard).toHaveAttribute("data-state", "needs_input");
      assert.notEqual(
        await parentBoard
          .locator(".board-light")
          .evaluate((element) => getComputedStyle(element).backgroundColor),
        waitingColor,
      );
      await input("w");
      await expect(parentBoard).toHaveAttribute("data-state", "working");
      await input("i");
      await expect(parentBoard).toHaveAttribute("data-state", "waiting");
      await assertAccessible(page);
      await page.screenshot({
        path: evidencePath("orchestrator-waiting.png"),
        animations: "disabled",
      });
      const stop = await call(parent.controlToken, "stop", {
        id: childId,
        idempotencyKey: "waiting-stop",
      });
      assert.equal(stop.body.result.status, "succeeded");
      await expect(parentBoard).toHaveAttribute("data-state", "quiet_ok");
      return;
    }
    if (phase === "handoff") {
      await expect.poll(() => existsSync(`${credentials}.child-one`)).toBe(true);
      const child = await read("child-one");
      assert.match(child.args.at(-1), /Before stopping.*CI fails/s);
      const summary = "CI failed. <img src=x onerror=alert(1)>\n**Plain child-authored text**";
      const file = path.join(root, "handoff.txt");
      await writeFile(file, summary);
      const execFile = require("node:util").promisify(require("node:child_process").execFile);
      const cli = async (credential, args) => {
        const { stdout } = await execFile("foom", [...args, "--json"], {
          env: {
            PATH: credential.cliPath,
            FOOM_CONTROL_URL: credential.controlUrl,
            FOOM_CONTROL_TOKEN: credential.controlToken,
            FOOM_CONTROL_INSTANCE: credential.instanceId,
          },
          timeout: deadline(10000),
        });
        return JSON.parse(stdout).result;
      };
      const initial = await handoffMcp("tools/call", {
        name: "wait_for",
        arguments: { mode: "attention", timeoutMs: 0 },
      });
      assert.equal(initial.isError, false);
      assert.ok(initial.structuredContent.events.every((event) => event.kind !== "handoff"));
      const waitFrom = (cursor) =>
        cli(parent, ["wait-for", "--attention", "--cursor", cursor, "--timeout", "8"]);
      const otherTree = await call(parent.controlToken, "create_worktree", {
        idempotencyKey: "other-handoff-tree",
        branch: "child-other",
      });
      const otherChild = await call(parent.controlToken, "launch", {
        idempotencyKey: "other-handoff-launch",
        worktreeId: otherTree.body.result.resultId,
        agent: "claude",
      });
      assert.equal(otherChild.body.result.status, "succeeded");
      const otherId = otherChild.body.result.resultId;
      const scoped = call(parent.controlToken, "wait_for", {
        ids: [otherId],
        until: "handoff",
        timeoutMs: 1000,
      });
      const waiting = waitFrom(initial.structuredContent.cursor);
      const waitDeadline = Date.now() + deadline(30000);
      const report = await cli(child, [
        "handoff",
        "--status",
        "failed",
        "--summary-file",
        file,
        "--link",
        "https://example.com/pull/514",
        "--idempotency-key",
        "report",
      ]);
      assert.equal(report.seq, 1);
      const missed = (await scoped).body.result;
      assert.equal(missed.timedOut, true);
      assert.deepEqual(
        missed.sessions.map(({ id }) => id),
        [otherId],
      );
      const rediscovered = await cli(parent, ["wait-for", "--until-event", "--timeout", "8"]);
      assert.deepEqual(rediscovered.changed, [childId]);
      assert.equal(rediscovered.timedOut, false);
      assert.deepEqual((await cli(parent, ["sessions"])).unreadHandoffs, [childId]);
      const filtered = await handoffMcp("tools/call", {
        name: "wait_for",
        arguments: { until: "handoff", timeoutMs: 0 },
      });
      assert.equal(filtered.isError, false);
      assert.deepEqual(filtered.structuredContent.changed, [childId]);
      // A fresh snapshot after acknowledgement must already contain the report.
      assert.deepEqual(
        (await call(parent.controlToken, "session_state", { id: childId })).body.result.handoff,
        { seq: 1, status: "failed", unread: true },
      );
      let woke = await waiting;
      while (woke.events.every((event) => event.kind !== "handoff")) {
        assert.ok(Date.now() < waitDeadline, "Handoff was not observed before the wait deadline");
        woke = await waitFrom(woke.cursor);
      }
      assert.equal(woke.timedOut, false);
      assert.deepEqual(
        woke.events.filter((event) => event.kind === "handoff"),
        [{ id: childId, kind: "handoff", reason: "failed", seq: 1 }],
      );
      assert.ok(!JSON.stringify(woke).includes("Plain child-authored text"));
      assert.ok(!JSON.stringify(woke).includes("https://example.com/pull/514"));
      const caughtUp = await handoffMcp("tools/call", {
        name: "wait_for",
        arguments: { mode: "attention", cursor: woke.cursor, timeoutMs: 0 },
      });
      assert.equal(caughtUp.isError, false);
      assert.ok(caughtUp.structuredContent.events.every((event) => event.kind !== "handoff"));
      // The original MCP connection can use the previously cached tool after elevation.
      const pulled = await handoffMcp("tools/call", {
        name: "read_handoff",
        arguments: { id: childId },
      });
      assert.equal(pulled.isError, false);
      assert.equal(pulled.structuredContent.summary, summary);
      const afterRead = await call(parent.controlToken, "wait_for", {
        mode: "attention",
        timeoutMs: 0,
      });
      assert.ok(afterRead.body.result.events.every((event) => event.kind !== "handoff"));
      assert.equal((await cli(parent, ["read-handoff", childId, "--seq", "1"])).summary, summary);
      const row = page.locator(`[data-drag-session="${childId}"]`);
      await expect(row.locator(".session-handoff")).toHaveText("■ failed");
      await row
        .locator("..")
        .getByRole("button", { name: /^Actions for/ })
        .click();
      await expect(page.locator(".handoff-summary")).toHaveText(summary);
      await expect(page.locator(".handoff-summary img")).toHaveCount(0);
      await expect(page.locator(".handoff-links a")).toHaveAttribute(
        "href",
        "https://example.com/pull/514",
      );
      await assertAccessible(page);
      await page.screenshot({
        path: evidencePath("child-handoff.png"),
        animations: "disabled",
      });
      await page.getByRole("textbox", { name: "Filter repositories and sessions" }).hover();
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Foom menu" }).click();
      await page.getByRole("menuitem", { name: "Developer", exact: true }).click();
      await page.getByRole("menuitem", { name: "Action log", exact: true }).click();
      await page.getByLabel("Action", { exact: true }).selectOption("handoff");
      const history = page.getByRole("region", { name: "Action history" });
      await expect(history.getByText("Handoff #1 (failed)")).toBeVisible();
      await expect(history).not.toContainText(summary);
      const log = await page.evaluate(() =>
        window.desktop.actionLog({ search: "", action: "handoff", status: "", offset: 0 }),
      );
      assert.equal(log.entries[0].actorId, childId);
      assert.equal(log.entries[0].parentId, parentId);
      assert.equal(existsSync(`${credentials}.reply-child-one`), false);
      await page.getByRole("searchbox").press("Escape");
      await page.evaluate(
        (id) => window.desktop.sidebarCommand({ kind: "take-over", id }),
        childId,
      );
      assert.equal(
        (
          await call(child.controlToken, "handoff", {
            status: "done",
            summary: "later",
            idempotencyKey: "later",
          })
        ).body.error,
        "no_parent",
      );
      assert.equal(
        (await call(parent.controlToken, "read_handoff", { id: childId })).body.error,
        "not_found",
      );
      return;
    }

    if (phase === "children") {
      const extraTree = await call(parent.controlToken, "create_worktree", {
        idempotencyKey: "tree-limit",
        branch: "child-limit",
      });
      assert.equal(extraTree.body.result.status, "succeeded");
      const refusedLaunch = await call(parent.controlToken, "launch", {
        idempotencyKey: "launch-limit",
        worktreeId: extraTree.body.result.resultId,
        agent: "claude",
      });
      assert.equal(refusedLaunch.status, 400);
      assert.equal(refusedLaunch.body.error, "capacity");
      const view = await openSettingsScreen(page, "general");
      await expect(
        view.getByRole("spinbutton", { name: "Concurrent children per orchestrator" }),
      ).toHaveValue("1");
      await closeSettingsScreen(view);
      await expect.poll(() => existsSync(`${credentials}.child-one`)).toBe(true);
      const child = await read("child-one");
      assert.deepEqual(child.args.slice(0, 9), [
        "--append-system-prompt",
        "--model=literal-prompt",
        "--system-prompt",
        "--effort=high",
        "--verbose",
        "--model",
        "fixture-model",
        "--effort",
        "high",
      ]);
      assert.equal(child.args.filter((arg) => arg === "--model").length, 1);
      const selectedState = (await call(parent.controlToken, "session_state", { id: childId })).body
        .result;
      assert.deepEqual(selectedState.selection, { model: "fixture-model", effort: "high" });
      assert.match(
        child.args.at(-1),
        /^Task from your Foom orchestrator.*\n\nSummarize the README$/s,
      );
      const childIdentity = (await call(child.controlToken, "whoami")).body.result;
      assert.equal(childIdentity.role, "agent");
      assert.equal(childIdentity.parentId, parentId);
      assert.equal(await connection(childId), "connecting");
      await connect(child);
      await expect.poll(() => connection(childId)).toBe("connected");
      // An idle fixture accepts a follow-up, then permission keys, without a review window.
      await expect
        .poll(
          async () =>
            (await call(parent.controlToken, "session_state", { id: childId })).body.result.state,
        )
        .toBe("quiet_ok");
      const followup = { id: childId, idempotencyKey: "prompt-1", text: "src/app.ts" };
      const sent = await call(parent.controlToken, "prompt", followup);
      assert.equal(sent.body.result.status, "succeeded");
      await expect.poll(() => existsSync(`${credentials}.reply-child-one`)).toBe(true);
      assert.equal(
        await readFile(`${credentials}.reply-child-one`, "utf8"),
        "\x1b[200~src/app.ts\x1b[201~\r",
      );
      assert.equal(
        (await call(parent.controlToken, "prompt", followup)).body.result.status,
        "succeeded",
      );
      await expect
        .poll(
          async () =>
            (await call(parent.controlToken, "session_state", { id: childId })).body.result
              .attentionKind,
        )
        .toBe("permission");
      const keys = await call(parent.controlToken, "send_keys", {
        id: childId,
        idempotencyKey: "keys-1",
        keys: ["y", "enter"],
      });
      assert.equal(keys.body.result.status, "succeeded");
      await expect.poll(() => existsSync(`${credentials}.reply-child-one-2`)).toBe(true);
      assert.equal(await readFile(`${credentials}.reply-child-one-2`, "utf8"), "y\r");
      assert.equal(
        await app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows().some(
            (window) => window.isVisible() && window.webContents.getURL().includes("confirmation"),
          ),
        ),
        false,
      );
      // No grandchildren: a child's credential cannot reach orchestration.
      assert.equal(
        (
          await call(child.controlToken, "create_worktree", {
            idempotencyKey: "x",
            branch: "nested",
          })
        ).status,
        403,
      );
      await expect
        .poll(
          async () => {
            const tail = await call(parent.controlToken, "tail", { id: childId, lines: 5 });
            return tail.body.result?.lines?.join("\n") ?? "";
          },
          { intervals: [1100], timeout: deadline(15000) },
        )
        .toContain("FOOM_AGENT_READY");
      const waited = await call(parent.controlToken, "wait_for", { ids: [childId], timeoutMs: 0 });
      assert.equal(waited.body.result.sessions[0].id, childId);
      // Children belong to their own checkout and retain an independent light.
      const childRow = page.locator(`[data-drag-session="${childId}"]`);
      const parentSession = page.locator(`[data-drag-session="${parentId}"]`);
      const childEntry = childRow.locator("..");
      const parentEntry = parentSession.locator("..");
      await expect(childRow).toHaveCount(1);
      await childRow.click();
      const worker = page.locator(".tile-title").getByRole("img", { name: "Worker" });
      await expect(worker).toBeVisible();
      await expect(worker.locator("title")).toHaveText(
        "Child of " + (await parentSession.locator(".session-name").innerText()),
      );
      const childMark = childRow.locator('.session-robot-mark[data-kind="rx"]');
      const parentMark = parentSession.locator('.session-robot-mark[data-kind="tx"]');
      await expect(childMark).toHaveAttribute("aria-hidden", "true");
      await expect(parentMark).toHaveCount(1);
      await expect(childRow).toHaveAttribute(
        "title",
        `Child of ${cliOnly ? "Antigravity" : "Claude Code"}`,
      );
      const checkout = childRow.locator('xpath=ancestor::div[@role="group"][1]/..');
      await expect(checkout.locator(".worktree-row").first()).toContainText("child-one");
      await expect(checkout.locator(`[data-drag-session="${parentId}"]`)).toHaveCount(0);
      await expect(childRow.locator(".board-light")).toHaveCount(1);
      await parentSession.focus();
      await expect(childEntry).toHaveAttribute("data-related", "true");
      await expect(childMark).toHaveAttribute("data-related", "true");
      await childRow.focus();
      await expect(parentEntry).toHaveAttribute("data-related", "true");
      await expect(parentMark).toHaveAttribute("data-related", "true");
      await page.getByRole("textbox", { name: "Filter repositories and sessions" }).focus();
      await childRow.hover();
      await expect(parentEntry).toHaveAttribute("data-related", "true");
      await expect(parentMark).toHaveAttribute("data-related", "true");
      await parentSession.hover();
      await expect(childEntry).toHaveAttribute("data-related", "true");
      await expect(childMark).toHaveAttribute("data-related", "true");
      await childRow.focus();
      // Finish the hover interaction before the later Settings checks: its panel
      // otherwise follows the stationary pointer and covers Settings navigation.
      await page.getByRole("textbox", { name: "Filter repositories and sessions" }).hover();
      await page.keyboard.press("Escape");
      await expect(page.locator(".row-menu")).toHaveCount(0);
      if (phase === "children") {
        await parentSession.click();
        await expect(childMark).toHaveAttribute("data-related", "true");
        await expect(childMark.locator(".robot-wave-inner")).toHaveCSS(
          "animation-name",
          "robot-receive",
        );
        await childRow.focus();
        await expect(parentMark.locator(".robot-wave-inner")).toHaveCSS(
          "animation-name",
          "robot-transmit",
        );
        await expect(childRow).toHaveCSS("box-shadow", "none");
        if (!cliOnly) {
          for (const colorScheme of ["light", "dark"]) {
            await parentSession.focus();
            await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
            await expect(page.locator("html")).toHaveCSS("color-scheme", colorScheme);
            await expect(childMark.locator(".robot-wave-inner")).toHaveCSS(
              "animation-name",
              "none",
            );
            await expect(childMark).toHaveCSS(
              "color",
              colorScheme === "light" ? "rgb(91, 43, 217)" : "rgb(155, 107, 255)",
            );
            for (const scale of [80, 100, 150]) {
              await evaluateSettings(
                page,
                (interfaceScale) => window.desktop.saveSetup({ interfaceScale }),
                scale,
              );
              await expect(childMark).toBeVisible();
              await expect(parentMark).toBeVisible();
              if (process.env.FOOM_SCREENSHOTS)
                await page.screenshot({
                  path: evidencePath(`477-marks-${colorScheme}-${scale}.png`),
                  animations: "disabled",
                });
            }
            await evaluateSettings(page, () => window.desktop.saveSetup({ interfaceScale: 100 }));
            await page.getByRole("button", { name: "Collapse sidebar", exact: true }).click();
            await expect(childMark).toBeVisible();
            await expect(parentMark).toBeVisible();
            const markBox = await childMark.boundingBox();
            const rowBox = await childRow.boundingBox();
            assert.ok(
              markBox &&
                rowBox &&
                markBox.x >= rowBox.x &&
                markBox.x + markBox.width <= rowBox.x + rowBox.width,
            );
            if (process.env.FOOM_SCREENSHOTS)
              await page.screenshot({
                path: evidencePath(`477-marks-${colorScheme}-compact.png`),
                animations: "disabled",
              });
            await page.getByRole("button", { name: "Expand sidebar", exact: true }).click();
          }
          await page.emulateMedia({ colorScheme: "dark", reducedMotion: "no-preference" });
        }
        await page.getByRole("textbox", { name: "Filter repositories and sessions" }).hover();
        await page.keyboard.press("Escape");
        await expect(page.locator(".row-menu")).toHaveCount(0);
      }
      await assertAccessible(page);
    }
    const stopped = await call(parent.controlToken, "stop", {
      idempotencyKey: "stop-1",
      id: childId,
    });
    assert.equal(stopped.body.result.status, "succeeded");
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => window.desktop.workspace())).terminals.find(
            (row) => row.orchestration?.role === "child",
          )?.exited,
      )
      .toBe(true);

    if (phase === "children" && !cliOnly) {
      const childRow = page.locator(`[data-drag-session="${childId}"]`);
      const parentRow = page.locator(`[data-drag-session="${parentId}"]`);
      const mark = childRow.locator(".session-robot-mark");
      await expect(childRow).toHaveAttribute("data-exited", "true");
      await page.emulateMedia({ reducedMotion: "no-preference" });
      for (const mode of ["light", "dark"]) {
        await page.emulateMedia({ colorScheme: mode });
        await parentRow.focus();
        await expect(mark).toHaveAttribute("data-related", "true");
        await expect(mark).toHaveAttribute("data-animated", "false");
        await expect(mark.locator(".robot-wave-inner")).toHaveCSS("animation-name", "none");
        await expect(mark).toHaveCSS(
          "color",
          mode === "light" ? "rgb(91, 43, 217)" : "rgb(155, 107, 255)",
        );
        if (process.env.FOOM_POLISH_SCREENSHOTS === "1") {
          await childRow.screenshot({
            path: evidencePath(`1045/exited-related-child-${mode}.png`),
            animations: "disabled",
          });
        }
      }
    }

    if (phase === "cleanup") {
      const hideApprovals = async () => {
        await confirmation.getByRole("button", { name: "Hide", exact: true }).click();
        await expect(page.locator(".board-confirmation-scrim")).toHaveCount(0);
      };
      // Both transports exercise profile opt-in, real Git proofs and automatic completion.
      // Keep an unrelated review pending: automatic policy must not wait behind it
      // or treat that queue's existing consent as its own approval.
      const pendingReview = await call(parent.controlToken, "remove_worktree", {
        idempotencyKey: "remove-1",
        worktreeId: tree.body.result.resultId,
      });
      assert.equal(pendingReview.body.result.status, "pending_confirmation");
      const confirmation = await approvalPage(app);
      await expect(confirmation.locator(".approval-row")).toHaveCount(1);
      await hideApprovals();
      const remote = path.join(root, "remote.git");
      git("clone", "--bare", repo, remote);
      git("remote", "add", "origin", remote);
      const policy = await openSettingsScreen(page, "repositories");
      await expect(
        policy.getByRole("checkbox", { name: /Auto-remove merged worktrees/ }),
      ).toHaveCount(0);
      await policy.getByRole("button", { name: "General", exact: true }).click();
      const autoRemove = policy.getByRole("checkbox", { name: "Auto-remove merged worktrees" });
      await expect(autoRemove).not.toBeChecked();
      await autoRemove.check();
      await expect
        .poll(
          async () =>
            (await page.evaluate(() => window.desktop.setupState())).settings
              .autoRemoveMergedWorktrees,
        )
        .toBe(true);
      await assertAccessible(policy);
      await closeSettingsScreen(policy);
      await expect(confirmation.locator(".approval-row")).toHaveCount(1);
      const automaticTree = await call(parent.controlToken, "create_worktree", {
        idempotencyKey: "auto-tree",
        branch: "auto-merged",
      });
      assert.equal(automaticTree.body.result.status, "succeeded");
      await call(parent.controlToken, "remove_worktree", {
        idempotencyKey: "auto-remove",
        worktreeId: automaticTree.body.result.resultId,
      });
      await expect
        .poll(
          async () =>
            (
              await call(parent.controlToken, "operation_status", {
                idempotencyKey: "auto-remove",
              })
            ).body.result.status,
        )
        .toBe("succeeded");
      assert.equal(
        String(git("worktree", "list", "--porcelain")).includes("refs/heads/auto-merged"),
        false,
      );
      assert.match(String(git("branch", "--list", "auto-merged")), /auto-merged/);
      await expect(confirmation.locator(".approval-row")).toHaveCount(1);
      assert.equal(
        (await call(parent.controlToken, "operation_status", { idempotencyKey: "remove-1" })).body
          .result.status,
        "pending_confirmation",
      );
      await expect(confirmation.getByRole("heading", { name: /auto-merged$/ })).not.toBeVisible();
      const dirtyAuto = await call(parent.controlToken, "create_worktree", {
        idempotencyKey: "auto-dirty-tree",
        branch: "auto-dirty",
      });
      const dirtyAutoTree = (
        await page.evaluate((repository) => window.desktop.worktrees(repository), repository)
      ).find((worktree) => worktree.branch === "auto-dirty");
      assert.ok(dirtyAutoTree);
      // Reviewers detach to inspect a PR head; ownership must survive it.
      git("-C", dirtyAutoTree.path, "checkout", "--detach", "HEAD");
      await writeFile(path.join(dirtyAutoTree.path, "untracked.txt"), "needs review");
      await call(parent.controlToken, "remove_worktree", {
        idempotencyKey: "auto-dirty-remove",
        worktreeId: dirtyAuto.body.result.resultId,
      });
      await expect(
        confirmation.getByRole("heading", { name: dirtyAutoTree.path, exact: true }),
      ).toBeVisible();
      await expect(confirmation.getByRole("list", { name: "Uncommitted changes" })).toContainText(
        "untracked.txt",
      );
      await expect(confirmation.getByRole("list", { name: "Uncommitted changes" })).toContainText(
        "untracked",
      );
      await clickApproval(
        confirmation,
        confirmation.getByRole("button", {
          name: "Discard 1 file and remove",
          exact: true,
        }),
      );
      await expect
        .poll(
          async () =>
            (
              await call(parent.controlToken, "operation_status", {
                idempotencyKey: "auto-dirty-remove",
              })
            ).body.result.status,
        )
        .toBe("succeeded");
      await hideApprovals();
      const view = await openSettingsScreen(page, "general");
      const toggle = view.getByRole("checkbox", { name: "Auto-remove merged worktrees" });
      await expect(toggle).toBeChecked();
      await toggle.uncheck();
      await expect
        .poll(
          async () =>
            (await page.evaluate(() => window.desktop.setupState())).settings
              .autoRemoveMergedWorktrees,
        )
        .toBe(false);
      await closeSettingsScreen(view);
      // With the policy off, clean merged branches still join the review batch.
      const extraTrees = [];
      for (const branch of ["batch-selected", "batch-declined"]) {
        const created = await call(parent.controlToken, "create_worktree", {
          idempotencyKey: `create-${branch}`,
          branch,
        });
        assert.equal(created.body.result.status, "succeeded");
        extraTrees.push({ branch, id: created.body.result.resultId });
      }
      const dirtyTree = (
        await page.evaluate((repository) => window.desktop.worktrees(repository), repository)
      ).find((worktree) => worktree.branch === "batch-selected");
      assert.ok(dirtyTree);
      await writeFile(path.join(dirtyTree.path, "uncommitted.txt"), "discard only by named action");
      const removal = await call(parent.controlToken, "remove_worktree", {
        idempotencyKey: "remove-1",
        worktreeId: tree.body.result.resultId,
      });
      assert.equal(removal.body.result.status, "pending_confirmation");
      await expect(confirmation.getByRole("heading", { name: /child-one$/ })).toBeVisible();
      for (const tree of extraTrees) {
        const queued = await call(parent.controlToken, "remove_worktree", {
          idempotencyKey: `remove-${tree.branch}`,
          worktreeId: tree.id,
        });
        assert.equal(queued.body.result.status, "pending_confirmation");
      }
      await expect(confirmation.locator(".approval-row")).toHaveCount(3);
      const removalRow = (branch) =>
        confirmation
          .locator(".approval-row")
          .filter({ has: confirmation.getByRole("heading", { name: new RegExp(`${branch}$`) }) });
      await expect(removalRow("child-one")).toContainText("Clean");
      await assertAccessible(confirmation);
      await confirmation.screenshot({
        path: evidencePath(`batch-removal-${cliOnly ? "agy" : "claude"}.png`),
        animations: "disabled",
      });
      const { startQuitOrdering } = require("./quit-diagnostics.js");
      const ordering = startQuitOrdering(app);
      try {
        await ordering.install();
        await clickApproval(
          confirmation,
          removalRow("child-one").getByRole("button", { name: /^Approve ·/ }),
        );
        await clickApproval(
          confirmation,
          removalRow("batch-selected").getByRole("button", {
            name: "Discard 1 file and remove",
            exact: true,
          }),
        );
        await clickApproval(
          confirmation,
          removalRow("batch-declined").getByRole("button", { name: "Decline", exact: true }),
        );
        for (const tree of extraTrees) {
          await expect
            .poll(
              async () =>
                (
                  await call(parent.controlToken, "operation_status", {
                    idempotencyKey: `remove-${tree.branch}`,
                  })
                ).body.result.status,
            )
            .toBe(tree.branch === "batch-selected" ? "succeeded" : "declined");
        }
      } finally {
        ordering.stop();
        context.diagnostic(`Removal approval ordering: ${JSON.stringify(ordering.snapshot())}`);
      }

      assert.equal(
        String(git("worktree", "list", "--porcelain")).includes("refs/heads/batch-selected"),
        false,
      );
      assert.equal(
        String(git("worktree", "list", "--porcelain")).includes("refs/heads/batch-declined"),
        true,
      );

      await expect
        .poll(
          async () =>
            (await call(parent.controlToken, "operation_status", { idempotencyKey: "remove-1" }))
              .body.result.status,
        )
        .toBe("succeeded");
      assert.match(String(git("branch", "--list", "child-one")), /child-one/);

      // Exercise whole-batch decisions through the real control and Git removal paths.
      for (const approve of [true, false]) {
        const batch = [];
        for (const suffix of ["one", "two"]) {
          const branch = `batch-${approve ? "all" : "none"}-${suffix}`;
          const created = await call(parent.controlToken, "create_worktree", {
            idempotencyKey: `create-${branch}`,
            branch,
          });
          assert.equal(created.body.result.status, "succeeded");
          batch.push({ branch, id: created.body.result.resultId });
        }
        for (const tree of batch) {
          await call(parent.controlToken, "remove_worktree", {
            idempotencyKey: `remove-${tree.branch}`,
            worktreeId: tree.id,
          });
        }
        await expect(confirmation.locator(".approval-row")).toHaveCount(2);
        if (approve) {
          await clickApproval(
            confirmation,
            confirmation.getByRole("button", {
              name: "Approve all clean removals (2)",
              exact: true,
            }),
          );
        } else {
          for (const tree of batch)
            await clickApproval(
              confirmation,
              removalRow(tree.branch).getByRole("button", { name: "Decline", exact: true }),
            );
        }
        for (const tree of batch) {
          await expect
            .poll(
              async () =>
                (
                  await call(parent.controlToken, "operation_status", {
                    idempotencyKey: `remove-${tree.branch}`,
                  })
                ).body.result.status,
            )
            .toBe(approve ? "succeeded" : "declined");
        }
        const inventory = String(git("worktree", "list", "--porcelain"));
        for (const { branch } of batch) {
          assert.equal(inventory.includes(`refs/heads/${branch}`), !approve);
        }
      }

      await assert.rejects(
        page.evaluate(() =>
          window.desktop.actionLog({ search: "", action: "", status: "", offset: -1 }),
        ),
      );
      await assert.rejects(
        page.evaluate(() =>
          window.desktop.actionLog({
            search: "",
            action: "",
            status: "",
            offset: 0,
            path: "/secret",
          }),
        ),
      );
      await page.getByRole("button", { name: "Foom menu" }).click();
      await page.getByRole("menuitem", { name: "Developer", exact: true }).click();
      await page.getByRole("menuitem", { name: "Action log", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Action log" })).toBeVisible();
      const history = page.getByRole("region", { name: "Action history" });
      await expect(history.getByText("make orchestrator", { exact: true }).first()).toBeVisible();
      await page.getByRole("searchbox").fill("remove_worktree");
      await page.getByLabel("Outcome", { exact: true }).selectOption("succeeded");
      await expect(history.getByText("remove worktree", { exact: true })).toHaveCount(6);
      await page.screenshot({
        path: evidencePath(`action-log-${cliOnly ? "agy" : "claude"}.png`),
        animations: "disabled",
      });
      await assertAccessible(page);
      await page.getByRole("searchbox").press("Escape");
      await expect(page.getByRole("heading", { name: "Action log" })).toHaveCount(0);

      // Making the orchestrator again is a no-op without a dialog.
      await page.evaluate(
        (id) => window.desktop.sidebarCommand({ kind: "make-orchestrator", id }),
        parentId,
      );
      const orchestrators = (
        await page.evaluate(() => window.desktop.workspace())
      ).terminals.filter((row) => row.orchestration?.role === "orchestrator");
      assert.equal(orchestrators.length, 1);

      // Keep a live child when its parent is revoked and exits.
      const liveTree = await call(parent.controlToken, "create_worktree", {
        idempotencyKey: "tree-live",
        branch: "child-live",
      });
      assert.equal(liveTree.body.result.status, "succeeded");
      const liveLaunch = await call(parent.controlToken, "launch", {
        idempotencyKey: "launch-live",
        worktreeId: liveTree.body.result.resultId,
        agent: cliOnly ? "claude" : "codex",
      });
      assert.equal(liveLaunch.body.result.status, "succeeded");
      const liveId = liveLaunch.body.result.resultId;
      await expect(page.locator('.board-row .session-robot-mark[data-kind="rx"]')).toHaveCount(1);

      if (!cliOnly) {
        let previous = (await call(parent.controlToken, "session_state", { id: liveId })).body
          .result;
        for (const [key, label] of [
          ["@", "Provider unavailable"],
          ["#", "Provider rate limit"],
          ["$", "Model switch requested"],
        ]) {
          const waiting = call(parent.controlToken, "wait_for", {
            ids: [liveId],
            after: { [liveId]: previous.revision },
            timeoutMs: 30000,
          });
          await page.evaluate(({ id, key }) => window.desktop.input(id, key), { id: liveId, key });
          await expect
            .poll(
              async () =>
                (await call(parent.controlToken, "session_state", { id: liveId })).body.result
                  .reason,
            )
            .toBe("provider_unavailable");
          const stalled = (await call(parent.controlToken, "session_state", { id: liveId })).body
            .result;
          assert.equal(stalled.state, "needs_input");
          assert.equal(stalled.attentionKind, "provider");
          assert.notEqual(stalled.revision, previous.revision);
          // A wait may wake on input invalidation before classification; waiting again
          // from that revision must expose the same fixed stall metadata.
          const awakened = (await waiting).body.result.sessions[0];
          const observed =
            awakened.reason === "provider_unavailable"
              ? awakened
              : (
                  await call(parent.controlToken, "wait_for", {
                    ids: [liveId],
                    after: { [liveId]: awakened.revision },
                    timeoutMs: 30000,
                  })
                ).body.result.sessions[0];
          assert.equal(observed.reason, "provider_unavailable");
          assert.equal(observed.attentionKind, "provider");
          const answered = await call(parent.controlToken, "send_keys", {
            id: liveId,
            keys: ["esc"],
            idempotencyKey: `provider-keys-${key.codePointAt(0)}`,
          });
          assert.equal(answered.body.result.status, "succeeded");
          await expect(
            page.getByRole("treeitem", { name: new RegExp(`Needs you.*${label}`) }),
          ).toBeVisible();
          previous = stalled;
        }
      }

      // Revoke ends orchestration on the same credential; the session keeps running.
      await parentRow
        .locator(":scope > .board-row")
        .getByRole("button", { name: /^Actions for/ })
        .click();
      await page.getByRole("menuitem", { name: "Revoke orchestrator" }).click();
      await expect
        .poll(async () => (await call(parent.controlToken, "whoami")).body.result?.role)
        .toBe("agent");
      assert.equal(
        (await call(parent.controlToken, "tail", { id: childId, lines: 1 })).status,
        403,
      );

      const liveChild = (await page.evaluate(() => window.desktop.workspace())).terminals.find(
        (row) => row.id === liveId,
      );
      assert.equal(liveChild.exited, false);
      await expect(page.getByText("Revoked orchestrator", { exact: true })).toBeVisible();
      await expect(page.locator('.board-row .session-robot-mark[data-kind="rx"]')).toHaveCount(1);
      const logged = await page.evaluate(() =>
        window.desktop.actionLog({
          search: "",
          action: "revoke_orchestrator",
          status: "succeeded",
          offset: 0,
        }),
      );
      assert.equal(logged.total, 1);
      // Re-grant visibly recovers this same running tile's previous live child.
      const regrant = page.evaluate(
        (id) => window.desktop.sidebarCommand({ kind: "make-orchestrator", id }),
        parentId,
      );
      const recovery = await confirmationPage(app, /^Make .+ the Foom orchestrator\?$/);
      await expect(recovery.getByText(/Re-granting this tile before Foom restarts/)).toBeVisible();
      await recovery.getByRole("button", { name: "Make orchestrator", exact: true }).click();
      await regrant;
      assert.equal((await directCall(parent.controlToken, "tail", { id: liveId })).status, 200);
      assert.equal(
        (
          await directCall(parent.controlToken, "prompt", {
            id: liveId,
            text: "Continue",
            idempotencyKey: "regrant-prompt",
          })
        ).body.result.status,
        "succeeded",
      );
      assert.equal(
        (
          await directCall(parent.controlToken, "send_keys", {
            id: liveId,
            keys: ["enter"],
            idempotencyKey: "regrant-keys",
          })
        ).body.result.status,
        "succeeded",
      );
      await page.evaluate(
        (id) => window.desktop.sidebarCommand({ kind: "revoke-orchestrator", id }),
        parentId,
      );

      await page.evaluate(() => window.desktop.clearActionLog());
      assert.equal(
        (
          await page.evaluate(() =>
            window.desktop.actionLog({ search: "", action: "", status: "", offset: 0 }),
          )
        ).total,
        0,
      );

      // Exit revokes the credential itself; the snapshot keeps the history.
      await page.evaluate((id) => window.desktop.input(id, "q"), parentId);
      await expect.poll(async () => (await call(parent.controlToken, "whoami")).status).toBe(401);
      const after = (await page.evaluate(() => window.desktop.workspace())).terminals.find(
        (row) => row.id === parentId,
      );
      assert.equal(after.orchestration.active, false);
      await expect(page.getByText("Exited orchestrator", { exact: true })).toBeVisible();
      await expect(page.locator('.board-row .session-robot-mark[data-kind="rx"]')).toHaveCount(1);
      const childCount = (await page.evaluate(() => window.desktop.workspace())).terminals.filter(
        (row) => row.orchestration?.role === "child" && row.orchestration.parentId === parentId,
      ).length;
      await parentRow
        .locator(":scope > .board-row")
        .getByRole("button", { name: /^Actions for/ })
        .click();
      await page.getByRole("menuitem", { name: "Close", exact: true }).click();
      const refusal = page.getByRole("alert");
      await expect(refusal).toContainText(
        `Close its ${childCount} ${childCount === 1 ? "child" : "children"} first.`,
      );
      if (!cliOnly) {
        for (const theme of ["eclipse-light", "eclipse-dark"]) {
          await evaluateSettings(
            page,
            (interfaceTheme) => window.desktop.saveSetup({ interfaceTheme }),
            theme,
          );
          await page.screenshot({
            path: evidencePath(`975-close-refusal-${theme}.png`),
            animations: "disabled",
          });
        }
      }
      await page.getByRole("button", { name: "Dismiss", exact: true }).click();
      await assert.rejects(
        page.evaluate((id) => window.desktop.sidebarCommand({ kind: "close", id }), parentId),
        new RegExp(`foom-error:session-has-children:${childCount}`),
      );
      assert.ok(after.orchestration.history.some((entry) => entry.action === "remove_worktree"));
    }
  }

  // Attachment is per launch: nothing written to the user's agent config or the repository.
  const homeEntries = await readdir(home);
  for (const name of [".claude", ".claude.json", ".codex", ".gemini"])
    assert.ok(!homeEntries.includes(name), `${name} was written`);
  const repoEntries = await readdir(repo);
  for (const name of [".mcp.json", ".claude", ".codex"])
    assert.ok(!repoEntries.includes(name), `${name} was written to the repository`);
}

module.exports = { runOrchestratorScenario };
