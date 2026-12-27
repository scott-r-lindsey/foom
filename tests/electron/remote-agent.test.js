const { remoteFixturePrompt } = require("./agent-isolation.js");
const { measureClose, closeTiming } = require("./close-timing.js");
const { colorQueryFixture, oscColor } = require("./color-query-fixture.js");
const { test } = require("./test-shard.js");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { createConnection } = require("node:net");
const { existsSync } = require("node:fs");
const {
  mkdir,
  rename,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} = require("node:fs/promises");
const path = require("node:path");
const { tmpdir } = require("node:os");
const { gitSync } = require("../helpers/git.js");
const { launchTrustedParent } = require("./agent-fixture.js");
const { deadline, expect } = require("./test-policy.js");
const {
  evaluateSettings,
  FAKE_ORCHESTRATED_CLAUDE,
  launchApp,
  boardPage,
  quitAndWait,
  confirmationPage,
  fixtureCleanup,
  removeAfterApps,
} = require("./harness.js");
const { auditProcesses } = require("./process-audit.js");

test("a local orchestrator launches and resumes a remote child with private hooks, restricted MCP and handoff", {
  skip: process.platform === "win32",
  timeout: deadline(90_000),
}, async (context) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "fra-")));
  removeAfterApps(context, root);
  const remoteHome = await mkdtemp(path.join(await realpath("/tmp"), "r a'h-"));
  const legacyHome = await mkdtemp(path.join(await realpath("/tmp"), "fsl-"));
  removeAfterApps(context, remoteHome);
  removeAfterApps(context, legacyHome);
  const useLegacyHost = path.join(root, "use-legacy-slot-host");
  const legacyAgentRecord = path.join(root, "legacy-slot-child.json");
  const bin = path.join(root, "bin");
  const remoteBin = path.join(root, "remote-bin");
  const repo = path.join(root, "app");
  const home = path.join(root, "home");
  const remoteRepo = path.join(root, "remote-repo");
  const literalSecrets = [
    "literal-prefix Bearer fixture-credential",
    "other-prefix password=fixture-other",
  ];
  const parityScreen =
    [
      "PARITY_FINAL_SCREEN",
      ...literalSecrets,
      "Bearer fixture-unconfigured",
      "password=fixture-secret",
    ].join("\r\n") + "\r\n";
  const remoteTree = path.join(root, "remote-tree");
  const localSlotReady = path.join(root, "local-slot-ready");
  for (const dir of [bin, remoteBin, repo, home, remoteRepo, remoteTree])
    await mkdir(dir, { mode: 0o700 });
  await mkdir(path.join(remoteRepo, ".git", "worktrees", "fixture"), { recursive: true });
  await writeFile(
    path.join(remoteTree, ".git"),
    `gitdir: ${path.join(remoteRepo, ".git", "worktrees", "fixture")}\n`,
  );
  gitSync(["init", "-q", "-b", "main"], { cwd: repo });
  gitSync(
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
  await writeFile(
    path.join(bin, "claude"),
    FAKE_ORCHESTRATED_CLAUDE.replace(
      'process.stdout.write("FOOM_AGENT_READY',
      `if (args.some((arg) => arg.includes("EXIT_BEFORE_HANDOFF"))) {
  process.stdin.setRawMode(true);
  process.stdin.on("data", (bytes) => { if (bytes.toString() === "y") process.exit(23); });
  process.stdin.resume();
  process.stdout.write(${JSON.stringify(parityScreen)});
  return;
}
if (args.some((arg) => arg.includes("CHECK_LOCAL_SLOT_PATH"))) {
  const slot = require("node:child_process").spawnSync("foom-slot", [], { encoding: "utf8" });
  if (slot.status !== 2 || !slot.stderr.includes("usage: foom-slot")) throw new Error("local slot unavailable");
  require("node:fs").writeFileSync(${JSON.stringify(localSlotReady)}, "ready");
}
process.stdout.write("FOOM_AGENT_READY`,
    ) +
      `
const conversation = "saved-" + path.basename(process.cwd());
const req = require("node:http").request(process.env.FOOM_HOOK_URL, { method:"POST", headers:{Authorization:process.env.FOOM_TOKEN,"X-Foom-Session":process.env.FOOM_SESSION,"Content-Type":"application/json","X-Foom-Channel":process.env.FOOM_CHANNEL_lifecycle} }, res => res.resume());
req.on("error",()=>process.exit(1));
req.end(JSON.stringify({session_id:conversation,hook_event_name:"Stop"}));
`,
    { mode: 0o700 },
  );
  await symlink(process.execPath, path.join(bin, "node"));
  for (const tool of [
    "sh",
    "gzip",
    "uname",
    "head",
    "mkdir",
    "chmod",
    "mv",
    "mktemp",
    "sha256sum",
    "shasum",
    "cut",
    "wc",
    "tr",
    "rm",
    "ls",
  ]) {
    for (const directory of ["/usr/bin", "/bin"]) {
      try {
        await stat(path.join(directory, tool));
        await symlink(path.join(directory, tool), path.join(remoteBin, tool));
        break;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  }
  const shell = path.join(remoteBin, "fixture-shell");
  await writeFile(
    shell,
    `#!/bin/sh\nif [ "$1" = "-ilc" ]; then printf "\\000FOOM_PATH\\000%s\\000" "$PATH"; exit 0; fi\n${remoteFixturePrompt}\n`,
    { mode: 0o700 },
  );
  await writeFile(
    path.join(remoteBin, "git"),
    `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('worktree')) process.stdout.write('worktree ' + ${JSON.stringify(remoteTree)} + '\\0HEAD fixture\\0branch refs/heads/child-remote\\0\\0');
else if (args.includes('--git-common-dir')) console.log(${JSON.stringify(path.join(remoteRepo, ".git"))});
else if (args.includes('--absolute-git-dir')) console.log(${JSON.stringify(path.join(remoteRepo, ".git", "worktrees", "fixture"))});
else process.exit(2);
`,
    { mode: 0o700 },
  );
  const record = path.join(root, "remote-agent.json");
  const colorRecord = path.join(root, "agent-colors.json");
  const mcpRecord = path.join(root, "remote-mcp.json");
  const imageRecord = path.join(root, "remote-image.json");
  const exitEndpoint = path.join(root, "exit-endpoint");
  const exitRelease = path.join(root, "exit-release");
  await writeFile(
    path.join(remoteBin, "claude"),
    `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const { writeFileSync, renameSync } = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.1.296 (Claude Code)'); process.exit(0); }
if (args[0] === '--help') { console.log('--settings --mcp-config'); process.exit(0); }
if (args.some((arg) => arg.includes('LEGACY_VALIDATION_TASK'))) {
  const slot = spawnSync('foom-slot', []);
  writeFileSync(${JSON.stringify(legacyAgentRecord + ".tmp")}, JSON.stringify({args, slotError: slot.error?.code}));
  renameSync(${JSON.stringify(legacyAgentRecord + ".tmp")}, ${JSON.stringify(legacyAgentRecord)});
  process.stdin.resume();
  return;
}
if (args.some((arg) => arg.includes('EXIT_BEFORE_HANDOFF'))) {
  const fs = require('node:fs');
  const release = ${JSON.stringify(exitRelease)};
  const watcher = fs.watch(${JSON.stringify(root)}, finish);
  fs.writeFileSync(${JSON.stringify(exitEndpoint + ".tmp")}, process.env.FOOM_REMOTE_SOCKET);
  fs.renameSync(${JSON.stringify(exitEndpoint + ".tmp")}, ${JSON.stringify(exitEndpoint)});
  finish();
  function finish() {
    if (!fs.existsSync(release)) return;
    watcher.close();
    process.stdout.write(${JSON.stringify(parityScreen)}, () => process.exit(24));
  }
  return;
}
(async () => {
${colorQueryFixture(colorRecord)}
const env = process.env;
const conversation = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : require('node:crypto').randomUUID();
function hook(event) {
  const result = spawnSync(env.FOOM_REMOTE_HELPER, ['--observe','lifecycle','stdin','silent','unordered'], { env, input: JSON.stringify({ session_id: conversation, hook_event_name: event, transcript_path: '/never/read' }), encoding: 'utf8' });
  if (result.status !== 0) throw new Error('fixture hook failed');
}
function save(file, value) { writeFileSync(file + '.tmp', JSON.stringify(value)); renameSync(file + '.tmp', file); }
const whoami = spawnSync(env.FOOM_REMOTE_HELPER, ['--cli','whoami','--json'], { env, encoding: 'utf8' });
const wait = (overrides) => {
  const { status, stderr } = spawnSync('foom', ['wait-for','--attention','--timeout','0','--json'], { env: {...env, ...overrides}, encoding: 'utf8' });
  return { status, stderr };
};
const slot = spawnSync('foom-slot', [], { env, encoding: 'utf8' });
const slotUsage = { status: slot.status, stderr: slot.stderr };
const deniedWait = wait({ FOOM_REMOTE_TOKEN: 'wrong' });
const unavailableWait = wait({ FOOM_REMOTE_SOCKET: env.FOOM_REMOTE_SOCKET + '.missing' });
save(${JSON.stringify(record)}, { args, env: Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith('FOOM_'))), pid: process.pid, whoami: whoami.stdout, slotUsage, deniedWait, unavailableWait });
process.stdout.write('\\x1b[?2004hREMOTE_AGENT_READY\\r\\n');
hook('UserPromptSubmit');
process.stdin.setRawMode(true);
let imageInput = '';
process.stdin.on('data', (bytes) => {
  const key = bytes.toString();
  if (imageInput || key.startsWith('\\x1b')) {
    imageInput += key;
    if (imageInput.includes('\\x1b[201~')) {
      save(${JSON.stringify(imageRecord)}, {input:imageInput});
      imageInput = '';
    }
    return;
  }
  if (key.includes('1')) {
    let catalog = '';
    let page;
    do {
      // The catalog needs only the manual command and cursor understood by older helpers.
      const flags = page === undefined ? [] : ['--page', String(page)];
      const reply = spawnSync('foom', ['manual', '--section', 'control-errors', ...flags, '--json'], { env, encoding: 'utf8' });
      if (reply.status !== 0) throw new Error('fixture manual read failed');
      const result = JSON.parse(reply.stdout);
      catalog += result.text;
      page = result.nextPage;
    } while (page !== undefined);
    const messages = [
      {jsonrpc:'2.0', id:1, method:'initialize', params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'fixture',version:'1'}}},
      {jsonrpc:'2.0', method:'notifications/initialized'},
      {jsonrpc:'2.0', id:2, method:'tools/list'},
      {jsonrpc:'2.0', id:3, method:'tools/call', params:{name:'whoami',arguments:{}}},
      {jsonrpc:'2.0', id:4, method:'tools/call', params:{name:'manual',arguments:{}}},
      {jsonrpc:'2.0', id:5, method:'tools/call', params:{name:'open_preview',arguments:{path:'/remote/file'}}},
      {jsonrpc:'2.0', id:6, method:'tools/call', params:{name:'handoff',arguments:{status:'done',summary:'Remote fixture complete',review:{verdict:'clean'},idempotencyKey:'remote-report'}}},
      {jsonrpc:'2.0', id:7, method:'tools/call', params:{name:'manual',arguments:{section:'orchestrator-playbook'}}},
      {jsonrpc:'2.0', id:8, method:'tools/call', params:{name:'manual',arguments:{section:'orchestrator-playbook',page:1}}},
      {jsonrpc:'2.0', id:9, method:'tools/call', params:{name:'manual',arguments:{section:'orchestrator-playbook',page:999}}},
    ];
    const result = spawnSync(env.FOOM_REMOTE_HELPER, ['--mcp'], { env, input: messages.map(value => JSON.stringify(value)).join('\\n') + '\\n', encoding:'utf8' });
    save(${JSON.stringify(mcpRecord)}, { status:result.status, output:result.stdout, catalog });
  }
  if (key.includes('2')) { hook('PermissionRequest'); process.stdout.write('Continue? (y/n)\\r\\n'); }
  if (key.includes('3')) {
    process.stdout.write('\\x1b[2J\\x1b[HREMOTE_WORKING\\r\\n');
    hook('PreToolUse');
  }
});
process.stdin.resume();
})().catch(() => process.exit(1));
`,
    { mode: 0o700 },
  );
  const pids = path.join(root, "ssh-pids");
  const slowClose = path.join(root, "slow-close");
  const slowCloseReached = path.join(root, "slow-close-reached");
  await writeFile(
    path.join(bin, "ssh"),
    `#!${process.execPath}
const {spawn} = require('node:child_process');
const {appendFileSync, existsSync, watch, writeFileSync} = require('node:fs');
const args = process.argv.slice(2); const split = args.indexOf('--');
if (args.at(-1) === 'uname -s; uname -m') { process.stdout.write(require('node:os').type() + '\\n' + (process.arch === 'x64' ? 'x86_64' : process.platform === 'darwin' ? 'arm64' : 'aarch64') + '\\n'); process.exit(0); }
if (args[split+1] !== 'fixture-agents') process.exit(2);
function connect() {
const legacy = existsSync(${JSON.stringify(useLegacyHost)});
const home = legacy ? ${JSON.stringify(legacyHome)} : ${JSON.stringify(remoteHome)};
if (!legacy) appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n');
const child = spawn('/bin/sh',['-c','exec '+args.slice(split+2).join(' ')],{env:{HOME:home,PATH:${JSON.stringify(remoteBin)},SHELL:${JSON.stringify(shell)},LANG:'C'},stdio:['pipe','pipe','pipe']});
process.stdin.pipe(child.stdin); child.stdout.pipe(process.stdout); child.stderr.pipe(process.stderr);
child.stdin.on('error',()=>{}); process.on('SIGTERM',()=>child.kill('SIGTERM')); child.on('close',code=>process.exit(code??1));
}
const gate = ${JSON.stringify(slowClose)};
if (!existsSync(gate)) connect();
else {
  const watcher = watch(require('node:path').dirname(gate), ready);
  writeFileSync(${JSON.stringify(slowCloseReached)}, '');
  function ready() {
    if (existsSync(gate)) return;
    watcher.close();
    connect();
  }
  ready();
}
`,
    { mode: 0o700 },
  );
  const artifact = path.resolve("build/remote-host/foom-host");
  const cleanup = fixtureCleanup(context);
  cleanup.audit ??= await auditProcesses(context);
  const daemon = spawn(artifact, ["--daemon"], {
    env: { HOME: remoteHome, PATH: remoteBin, SHELL: shell },
    stdio: ["ignore", "pipe", "pipe"],
  });
  cleanup.audit.add(daemon.pid);
  daemon.stderr.resume();
  cleanup.apps.push(async () => {
    if (daemon.exitCode === null && daemon.signalCode === null) {
      const closed = once(daemon, "close");
      daemon.kill("SIGTERM");
      await closed;
    }
  });
  await expect
    .poll(async () => {
      try {
        return (await stat(path.join(remoteHome, ".foom-host/host-v2.sock"))).isSocket();
      } catch {
        return false;
      }
    })
    .toBe(true);
  const credentials = path.join(root, "credentials");
  let { app, page, parent } = await launchTrustedParent(context, {
    repo,
    credentials,
    options: {
      fixture: "agent",
      env: { HOME: home, PATH: bin, TEST_FAKE_CREDENTIALS: credentials },
    },
  });
  cleanup.apps.push(cleanup.apps.shift());
  const request = (method, params = {}, headers = {}) =>
    fetch(parent.controlUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${parent.controlToken}`,
        "Content-Type": "application/json",
        ...headers,
      },
      body: JSON.stringify({ version: 1, instanceId: parent.instanceId, method, params }),
    });
  const call = async (method, params = {}, headers) => {
    const response = await request(method, params, headers);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.ok(body.result, JSON.stringify(body));
    return body.result;
  };
  const settle = async (method, params) => {
    let operation = await call(method, params);
    await expect
      .poll(
        async () => {
          if (operation.status === "running" || operation.status === "pending_confirmation")
            operation = await call("operation_status", { operationId: operation.operationId });
          return operation.status !== "running" && operation.status !== "pending_confirmation";
        },
        { timeout: deadline(30000) },
      )
      .toBe(true);
    assert.equal(
      operation.status,
      "succeeded",
      `${method}: ${operation.reason ?? operation.status}`,
    );
    return operation;
  };
  const parentId = (await call("whoami")).terminalId;
  const elevate = page.evaluate(
    (id) => window.desktop.sidebarCommand({ kind: "make-orchestrator", id }),
    parentId,
  );
  const confirmation = await confirmationPage(app, /^Make .+ the Foom orchestrator\?$/);
  await confirmation.getByRole("button", { name: "Make orchestrator", exact: true }).click();
  await elevate;
  const tree = await settle("create_worktree", {
    branch: "child-remote",
    idempotencyKey: "remote-tree",
  });
  const local = await page.evaluate(
    async (repository) =>
      (await window.desktop.worktrees(repository)).find((entry) => entry.branch === "child-remote")
        .path,
    repo,
  );
  await app.evaluate(
    (_electron, flags) => process.argv.push(...flags),
    [
      "--remote-agent-spike=fixture-agents",
      `--remote-agent-artifact=${artifact}`,
      `--remote-agent-local-checkout=${local}`,
      `--remote-agent-repository=${remoteRepo}`,
      `--remote-agent-worktree=${remoteTree}`,
    ],
  );
  // A real remote discovery miss must retain a fixed diagnostic, never host text.
  await rename(path.join(remoteBin, "claude"), path.join(remoteBin, "claude-hidden"));
  const missing = await call("launch", {
    worktreeId: tree.resultId,
    agent: "claude",
    idempotencyKey: "remote-missing-agent",
  });
  assert.equal(missing.status, "failed");
  assert.equal(missing.reason, "remote_agent_unavailable");
  await rename(path.join(remoteBin, "claude-hidden"), path.join(remoteBin, "claude"));
  const localTree = await settle("create_worktree", {
    branch: "child-local",
    idempotencyKey: "local-tree",
  });
  const unavailable = await call("launch", {
    worktreeId: localTree.resultId,
    agent: "codex",
    idempotencyKey: "local-missing-agent",
  });
  assert.equal(unavailable.status, "failed");
  assert.equal(unavailable.reason, "agent_unavailable");
  const detailed = { "Foom-Control-Launch-Refusals": "1" };
  const localPath = await page.evaluate(
    async (repository) =>
      (await window.desktop.worktrees(repository)).find((entry) => entry.branch === "child-local")
        .path,
    repo,
  );
  const marker = path.join(localPath, ".git");
  const backup = path.join(root, "original-worktree-marker");
  await rename(marker, backup);
  try {
    // Git sees an identical checkout mapping, but the bound filesystem entry changed.
    await writeFile(marker, await readFile(backup));
    const args = {
      worktreeId: localTree.resultId,
      idempotencyKey: "replaced-checkout",
      agent: "claude",
    };
    const conflict = await call("launch", args, detailed);
    assert.equal(conflict.status, "failed");
    assert.equal(conflict.reason, "conflict");
    assert.equal((await call("launch", args)).reason, "launch_failed");
    assert.deepEqual(
      await call("operation_status", { idempotencyKey: args.idempotencyKey }, detailed),
      conflict,
    );
  } finally {
    await rename(backup, marker);
  }
  // Save the managed permission first. The later defaults edit permits this
  // non-bypass flag, so the ordinary child admission check sees the conflict.
  await evaluateSettings(page, () =>
    window.desktop.saveSetup({ agentPermissions: { global: { codex: { level: "ask" } } } }),
  );
  await evaluateSettings(page, () =>
    window.desktop.saveSetup({ agentArguments: { codex: ["--sandbox", "workspace-write"] } }),
  );
  const permission = {
    worktreeId: localTree.resultId,
    idempotencyKey: "conflicting-permission",
    agent: "codex",
  };
  const forbidden = await call("launch", permission, detailed);
  assert.equal(forbidden.status, "failed");
  assert.equal(forbidden.reason, "forbidden");
  assert.equal((await call("launch", permission)).reason, "launch_failed");
  assert.deepEqual(
    await call("operation_status", { idempotencyKey: permission.idempotencyKey }, detailed),
    forbidden,
  );
  await evaluateSettings(page, () => window.desktop.saveSetup({ agentArguments: { codex: [] } }));
  await evaluateSettings(page, () =>
    window.desktop.saveSetup({ agentPermissions: { global: { codex: null } } }),
  );
  await evaluateSettings(page, async () => {
    const { settings } = await window.desktop.setupState();
    await window.desktop.saveSetup({ agents: { ...settings.agents, claude: false } });
  });
  const disabled = await call("launch", {
    worktreeId: localTree.resultId,
    agent: "claude",
    idempotencyKey: "local-disabled-agent",
  });
  assert.equal(disabled.status, "failed");
  assert.equal(disabled.reason, "agent_disabled");
  await evaluateSettings(page, async () => {
    const { settings } = await window.desktop.setupState();
    await window.desktop.saveSetup({ agents: { ...settings.agents, claude: true } });
  });
  // Register fixture literals in the hub's production redaction registry.
  await app.evaluate(
    (_electron, { modulePath, secrets }) => {
      const load = process.getBuiltinModule("node:module").createRequire(modulePath);
      load(modulePath).addTailSecrets(secrets);
    },
    { modulePath: path.resolve("build/main/evaluator/terminal-tail.js"), secrets: literalSecrets },
  );
  let liveTail;
  for (const [kind, worktreeId, exitCode] of [
    ["LOCAL", localTree.resultId, 23],
    ["REMOTE", tree.resultId, 24],
  ]) {
    const child = await settle("launch", {
      worktreeId,
      agent: "claude",
      prompt: "EXIT_BEFORE_HANDOFF",
      idempotencyKey: `early-${kind}`,
    });
    const id = child.resultId;
    if (kind === "REMOTE") {
      await expect.poll(() => existsSync(exitEndpoint)).toBe(true);
      const agentSocket = await readFile(exitEndpoint, "utf8");
      assert.ok(existsSync(agentSocket));
      const connected = (await readFile(pids, "utf8")).trim().split("\n");
      await writeFile(slowClose, "");
      try {
        process.kill(Number(connected.at(-1)), "SIGTERM");
        await expect.poll(() => existsSync(slowCloseReached)).toBe(true);
        await writeFile(exitRelease, "");
        // The daemon revokes the fixture endpoint on exit. Keep SSH disconnected
        // until that happens, before requesting any control tail.
        await expect.poll(() => existsSync(agentSocket)).toBe(false);
      } finally {
        await rm(slowClose);
        await rm(slowCloseReached, { force: true });
      }
    }
    if (kind === "LOCAL") {
      await expect
        .poll(() => page.evaluate(async (id) => (await window.desktop.tail(id, 80)).join("\n"), id))
        .toContain("PARITY_FINAL_SCREEN");
      assert.notEqual((await call("session_state", { id })).state, "exited");
      liveTail = await call("tail", { id });
      assert.deepEqual(liveTail.lines, [
        "PARITY_FINAL_SCREEN",
        "[REDACTED SECRET]",
        "[REDACTED SECRET]",
        "Bearer [REDACTED]",
        "[REDACTED CREDENTIAL]",
      ]);
      await settle("send_keys", { id, keys: ["y"], idempotencyKey: "finish-live-parity" });
    }
    await expect.poll(async () => (await call("session_state", { id })).exitCode).toBe(exitCode);
    const state = await call("session_state", { id });
    assert.equal(state.state, "exited");
    assert.equal(state.handoff, undefined);
    if (kind === "REMOTE") {
      const tail = await call("tail", { id });
      assert.equal(tail.untrusted, true);
      assert.deepEqual(tail.lines, liveTail.lines);
      assert.equal(tail.truncated, liveTail.truncated);
      await assert.rejects(page.evaluate((id) => window.desktop.tail(id, 80), id));
    }
    await settle("close", { id, idempotencyKey: `close-early-${kind}` });
    assert.equal((await request("tail", { id })).status, 404);
  }
  const localChild = await settle("launch", {
    worktreeId: localTree.resultId,
    agent: "claude",
    idempotencyKey: "local-child",
    prompt: "CHECK_LOCAL_SLOT_PATH",
  });
  assert.deepEqual(localChild.placement, { kind: "local" });
  await expect.poll(() => existsSync(localSlotReady)).toBe(true);
  const localRow = (await page.evaluate(() => window.desktop.workspace())).terminals.find(
    (row) => row.id === localChild.resultId,
  );
  assert.deepEqual(localRow.placement, { kind: "local" });
  await expect
    .poll(async () => (await call("session_state", { id: localChild.resultId })).placement)
    .toEqual({ kind: "local" });
  await evaluateSettings(page, () => window.desktop.saveSetup({ terminalTheme: "foom-dark" }));
  const child = await settle("launch", {
    worktreeId: tree.resultId,
    agent: "claude",
    prompt: "Work on the remote fixture",
    idempotencyKey: "remote-launch",
  });
  assert.deepEqual(child.placement, { kind: "remote", host: "fixture-agents" });
  const id = child.resultId;
  const row = async () =>
    (await page.evaluate(() => window.desktop.workspace())).terminals.find(
      (entry) => entry.id === id,
    );
  await expect.poll(async () => (await row())?.execution?.phase).toBe("working");
  assert.equal((await row()).remote, true);
  assert.deepEqual((await call("session_state", { id })).placement, child.placement);
  const first = JSON.parse(await readFile(record, "utf8"));
  const darkColors = JSON.parse(await readFile(colorRecord, "utf8"));
  assert.ok(darkColors.includes(oscColor(10, "#f4efff")));
  assert.ok(darkColors.includes(oscColor(11, "#05040a")));
  for (const secret of [id, parentId, parent.controlToken])
    assert.ok(!JSON.stringify(first).includes(secret));
  assert.equal(JSON.parse(first.whoami).role, "child");
  assert.equal(first.slotUsage.status, 2);
  assert.match(first.slotUsage.stderr, /usage: foom-slot -- <command>/);
  assert.ok(first.args.some((arg) => arg.includes("foom-slot -- COMMAND")));
  assert.deepEqual(first.deniedWait, { status: 3, stderr: '{"error":"forbidden"}\n' });
  assert.deepEqual(first.unavailableWait, {
    status: 4,
    stderr: '{"error":"unavailable","reason":"service-unavailable"}\n',
  });
  assert.match(
    JSON.parse(first.whoami).guidance,
    /Before stopping when finished, blocked, or CI fails/,
  );
  assert.doesNotMatch(JSON.parse(first.whoami).guidance, /As orchestrator|The human may make you/);
  assert.ok(!JSON.parse(first.whoami).terminalId);
  const legacyBuild = "b".repeat(64);
  // This plain Node daemon needs the same controlled readings as the fixture SEA.
  const legacy = spawn(
    process.execPath,
    [
      "-e",
      `const resources = require(${JSON.stringify(path.resolve("build/terminal-host/remote/resources.js"))});
       resources.launchResources = async () => ({
         cores: 64, load: [0, 0, 0], memoryTotal: 256 * 1024 ** 3, memoryAvailable: 128 * 1024 ** 3,
       });
       const { serveHost } = require(${JSON.stringify(path.resolve("build/terminal-host/remote/daemon.js"))});
       const host = serveHost(${JSON.stringify(legacyBuild)}, 0o077);
       process.once("SIGTERM", () => void host.close().catch(() => process.exit(1)));`,
    ],
    {
      env: { HOME: legacyHome, PATH: remoteBin, SHELL: shell },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  cleanup.audit.add(legacy.pid);
  legacy.stderr.resume();
  cleanup.apps.push(async () => {
    if (legacy.exitCode === null && legacy.signalCode === null) {
      const closed = once(legacy, "close");
      legacy.kill("SIGTERM");
      await closed;
    }
  });
  await openBusyLegacyShell(legacyHome, legacyBuild);
  const legacyTree = await settle("create_worktree", {
    branch: "child-legacy",
    idempotencyKey: "legacy-slot-tree",
  });
  const legacyLocal = await page.evaluate(
    async (repository) =>
      (await window.desktop.worktrees(repository)).find((entry) => entry.branch === "child-legacy")
        .path,
    repo,
  );
  const mapRemoteCheckout = (directory) =>
    app.evaluate((_electron, checkout) => {
      const arg = process.argv.findIndex((entry) =>
        entry.startsWith("--remote-agent-local-checkout="),
      );
      process.argv[arg] = `--remote-agent-local-checkout=${checkout}`;
    }, directory);
  await mapRemoteCheckout(legacyLocal);
  await writeFile(useLegacyHost, "");
  try {
    const legacyChild = await settle("launch", {
      worktreeId: legacyTree.resultId,
      agent: "claude",
      prompt: "LEGACY_VALIDATION_TASK",
      idempotencyKey: "legacy-slot-launch",
    });
    assert.deepEqual(legacyChild.placement, child.placement);
    assert.equal(legacyChild.pressure?.measured, true);
    assert.equal(legacyChild.pressure?.budget, 64);
    await expect.poll(() => existsSync(legacyAgentRecord)).toBe(true);
    const legacyRecord = JSON.parse(await readFile(legacyAgentRecord, "utf8"));
    assert.equal(legacyRecord.slotError, "ENOENT");
    assert.ok(
      legacyRecord.args.some(
        (arg) =>
          arg.includes("shared host validation schedule or wrapper") &&
          arg.includes("LEGACY_VALIDATION_TASK"),
      ),
    );
    assert.equal(legacy.exitCode, null, "busy older daemon must not upgrade during launch");
    await settle("stop", { id: legacyChild.resultId, idempotencyKey: "legacy-slot-stop" });
    await expect
      .poll(async () => (await call("session_state", { id: legacyChild.resultId })).state)
      .toBe("exited");
    await settle("close", { id: legacyChild.resultId, idempotencyKey: "legacy-slot-close" });
  } finally {
    await rm(useLegacyHost);
    await mapRemoteCheckout(local);
  }
  await settle("send_keys", { id, keys: ["2"], idempotencyKey: "remote-permission" });
  await expect.poll(async () => (await row())?.execution?.phase).toBe("blocked");
  await settle("send_keys", { id, keys: ["1"], idempotencyKey: "remote-mcp" });
  await expect
    .poll(async () => {
      try {
        return JSON.parse(await readFile(mcpRecord, "utf8")).status;
      } catch {
        return -1;
      }
    })
    .toBe(0);
  await expect.poll(async () => (await row())?.mcpConnection).toBe("connected");
  const mcp = JSON.parse(await readFile(mcpRecord, "utf8"));
  for (const secret of [id, parentId, parent.controlToken]) assert.ok(!mcp.output.includes(secret));
  const results = mcp.output
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const childGuidance = JSON.parse(first.whoami).guidance;
  assert.ok(results.find((value) => value.id === 1).result.instructions.includes(childGuidance));
  assert.equal(
    results.find((value) => value.id === 3).result.structuredContent.guidance,
    childGuidance,
  );
  assert.deepEqual(
    results
      .find((value) => value.id === 2)
      .result.tools.map((tool) => tool.name)
      .sort(),
    ["handoff", "manual", "whoami"],
  );
  assert.equal(
    results.find((value) => value.id === 5).result.structuredContent.error,
    "phase_2_restricted",
  );
  const firstPage = results.find((value) => value.id === 7).result.structuredContent;
  assert.equal(firstPage.nextPage, 1);
  assert.match(firstPage.text, /\n\n$/u);
  const secondPage = results.find((value) => value.id === 8).result.structuredContent;
  assert.equal(secondPage.page, firstPage.nextPage);
  assert.equal(
    results.find((value) => value.id === 9).result.structuredContent.error,
    "invalid_request",
  );
  const { launchReasons, launchRefusals } = require("../../build/shared/launch-failure.js");
  const { removalReasons } = require("../../build/main/worktree-outcome.js");
  for (const [code, explanation] of Object.entries({
    ...launchReasons,
    ...launchRefusals,
    ...removalReasons,
  }))
    assert.ok(mcp.catalog.includes(`${code}\n\n${explanation}`), `Missing manual code ${code}`);
  assert.equal((await call("read_handoff", { id })).summary, "Remote fixture complete");
  await settle("send_keys", { id, keys: ["3"], idempotencyKey: "remote-working" });
  // The fixture has answered its permission prompt; do not race a working hook
  // against a still-visible screen blocker.
  await expect
    .poll(async () => (await page.evaluate((id) => window.desktop.tail(id, 40), id)).join("\n"))
    .toContain("REMOTE_WORKING");
  await expect.poll(async () => (await row())?.execution?.phase).toBe("working");
  const connectedPids = (await readFile(pids, "utf8")).trim().split("\n");
  const firstSsh = Number(connectedPids.at(-1));
  process.kill(firstSsh, "SIGTERM");
  await expect
    .poll(async () => (await readFile(pids, "utf8")).trim().split("\n").length)
    .toBe(connectedPids.length + 1);
  await expect
    .poll(() =>
      page.evaluate(async (id) => {
        try {
          return (await window.desktop.tail(id, 40)).join("\n");
        } catch {
          return "";
        }
      }, id),
    )
    .toContain("REMOTE_WORKING");
  await expect.poll(async () => (await row())?.exited).not.toBe(true);
  assert.equal(JSON.parse(await readFile(record, "utf8")).pid, first.pid);
  // The same explicit paste capability uploads over fixture SSH management.
  await page.locator(`[data-drag-session="${id}"]`).press("Enter");
  const remoteTerminal = page.locator(".terminal-tile").filter({ hasText: "REMOTE_WORKING" });
  await expect(remoteTerminal).toBeVisible();
  await app.evaluate(async ({ clipboard, ClipboardItem }, encoded) => {
    await clipboard.write([
      new ClipboardItem({ "image/png": new Blob([Buffer.from(encoded, "base64")]) }),
    ]);
  }, "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAeklEQVR4nO3RwQkAMAwDsey/dDpEH6L0wAPo8OzO0/OCArSgAC0oQAsK0IICtKAALShACwrQggK0oAAtKEALCtCCArSgAC0oQAtuAzzh+wu4oAAtKEALCtCCArSgAC0oQAsK0IICtKAALShACwrQggK0oAAtKEALPg84Qafh0lRgkoQAAAAASUVORK5CYII=");
  await remoteTerminal.locator(".xterm-helper-textarea").focus();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+V" : "Control+V");
  await expect
    .poll(async () => {
      try {
        return JSON.parse(await readFile(imageRecord, "utf8")).input;
      } catch {
        return "";
      }
    })
    .toContain("[pasted image '");
  const imageInput = JSON.parse(await readFile(imageRecord, "utf8")).input;
  assert.ok(imageInput.startsWith("\x1b[200~[pasted image '"));
  assert.ok(imageInput.endsWith("'] \x1b[201~"));
  assert.equal(imageInput.split("\x1b[200~").length, 2);
  assert.doesNotMatch(imageInput, /[\r\n]/u);
  const remoteImage = imageInput
    .slice("\x1b[200~[pasted image '".length, -"'] \x1b[201~".length)
    .replaceAll("'\\''", "'");
  assert.ok(remoteImage.startsWith(remoteHome + path.sep));
  assert.equal((await readFile(remoteImage)).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal((await stat(remoteImage)).mode & 0o777, 0o600);
  await settle("stop", { id, idempotencyKey: "remote-stop" });
  await expect
    .poll(async () => {
      try {
        await stat(remoteImage);
        return true;
      } catch (error) {
        if (error.code === "ENOENT") return false;
        throw error;
      }
    })
    .toBe(false);
  await expect.poll(async () => (await row())?.exited).toBe(true);
  await expect
    .poll(async () => {
      try {
        await stat(first.env.FOOM_REMOTE_SOCKET);
        return false;
      } catch {
        return true;
      }
    })
    .toBe(true);
  await evaluateSettings(page, () => window.desktop.saveSetup({ terminalTheme: "foom-light" }));
  await page.evaluate((id) => window.desktop.sidebarCommand({ kind: "resume", id }), id);
  await expect
    .poll(async () => {
      try {
        return JSON.parse(await readFile(record, "utf8")).pid;
      } catch {
        return first.pid;
      }
    })
    .not.toBe(first.pid);
  const resumed = JSON.parse(await readFile(record, "utf8"));
  const lightColors = JSON.parse(await readFile(colorRecord, "utf8"));
  assert.ok(lightColors.includes(oscColor(10, "#14101f")));
  assert.ok(lightColors.includes(oscColor(11, "#f3f0fa")));
  assert.ok(resumed.args.includes("--resume"));
  await expect.poll(async () => (await row())?.execution?.phase).toBe("working");
  assert.notEqual(JSON.parse(resumed.whoami).alias, JSON.parse(first.whoami).alias);
  const profile = await app.evaluate(({ app }) => app.getPath("userData"));
  await expect
    .poll(
      async () =>
        (await page.evaluate(() => window.desktop.workspace())).terminals.find(
          (row) => row.id === localChild.resultId,
        )?.conversationId,
    )
    .toBeTruthy();
  await quitAndWait(app, async () => {
    await app.evaluate(({ app }) => app.quit());
    const dialog = await confirmationPage(app);
    await dialog.getByRole("button", { name: "Stop all and quit" }).click();
  });
  // Quit detaches the remote process. Restore deliberately maps the formerly local
  // checkout: saved placement must survive without rerouting that local child.
  process.kill(resumed.pid, 0);
  app = await launchApp(context, {
    fixture: "restored",
    args: [
      `--user-data-dir=${profile}`,
      "--remote-agent-spike=fixture-agents",
      `--remote-agent-artifact=${artifact}`,
      `--remote-agent-local-checkout=${localRow.worktree}`,
      `--remote-agent-repository=${remoteRepo}`,
      `--remote-agent-worktree=${remoteTree}`,
    ],
    env: { HOME: home, PATH: bin, TEST_FAKE_CREDENTIALS: credentials },
  });
  page = await boardPage(app);
  await expect.poll(async () => (await row())?.dormant).toBe(true);
  assert.equal((await row()).remote, true);
  await expect
    .poll(
      async () =>
        (await page.evaluate(() => window.desktop.workspace())).terminals.find(
          (row) => row.id === localChild.resultId,
        )?.dormant,
    )
    .not.toBe(true);
  const restoredLocal = (await page.evaluate(() => window.desktop.workspace())).terminals.find(
    (row) => row.id === localChild.resultId,
  );
  assert.equal(restoredLocal.remote, undefined);
  assert.deepEqual(restoredLocal.placement, { kind: "local" });
  await expect
    .poll(async () => {
      parent = JSON.parse(await readFile(`${credentials}.app`, "utf8"));
      try {
        return (await call("whoami")).role;
      } catch {
        return "waiting";
      }
    })
    .toBe("orchestrator");
  // The role and repository metadata can return before the checkout proof links the child.
  await expect
    .poll(async () => {
      const response = await request("session_state", { id });
      const body = await response.json();
      if (response.status === 404 && body.error === "not_found") return false;
      assert.equal(response.status, 200);
      const link = (await row())?.orchestration;
      return body.result.id === id && link?.role === "child" && link.parentId === parentId;
    })
    .toBe(true);
  await rename(path.join(bin, "ssh"), path.join(bin, "ssh-hidden"));
  const unreachable = await call("close", { id, idempotencyKey: "unreachable-close" });
  assert.equal(unreachable.status, "failed");
  assert.equal(unreachable.reason, "remote_host_unreachable");
  assert.equal((await call("session_state", { id })).reason, "remote_host_unreachable");
  process.kill(resumed.pid, 0);
  await rename(path.join(bin, "ssh-hidden"), path.join(bin, "ssh"));
  await measureClose(app, page, id);
  await writeFile(slowClose, "hold connection until close is observed");
  const closeStarted = Date.now();
  const closing = settle("close", { id, idempotencyKey: "close-after-restart" });
  let hiddenMs;
  try {
    await expect.poll(async () => (await row())?.closeState).toBe("closing");
    await expect(page.locator(`[data-drag-session="${id}"]`)).toHaveCount(0);
    hiddenMs = Date.now() - closeStarted;
    await expect
      .poll(() => existsSync(slowCloseReached), { message: "Fake SSH entered the close hold" })
      .toBe(true);
    assert.equal((await call("session_state", { id })).closeState, "closing");
  } finally {
    await rm(slowClose);
    await closing;
  }
  context.diagnostic(
    `1048 remote fixture: row hidden in ${hiddenMs}ms while SSH was held; ${JSON.stringify(await closeTiming(app, page))}`,
  );
  await expect
    .poll(() => {
      try {
        process.kill(resumed.pid, 0);
        return false;
      } catch {
        return true;
      }
    })
    .toBe(true);
  await assert.rejects(stat(path.dirname(resumed.env.FOOM_REMOTE_SOCKET)), { code: "ENOENT" });
  assert.equal(await row(), undefined);
  const saved = JSON.parse(await readFile(path.join(profile, "sessions.json"), "utf8"));
  assert.equal(saved.find((row) => row.id === localChild.resultId).remote, undefined);
});

// Keep the older daemon busy with a live PTY and no extra negotiation socket.
async function openBusyLegacyShell(home, build) {
  const socket = path.join(home, ".foom-host/host-v2.sock");
  await expect.poll(() => existsSync(socket)).toBe(true);
  const { RemoteFrames, remoteFrame } = require("../../build/shared/remote-host-protocol.js");
  const channel = createConnection(socket);
  const frames = new RemoteFrames();
  try {
    await new Promise((resolve, reject) => {
      channel.once("error", reject);
      channel.once("close", () =>
        reject(new Error("legacy fixture disconnected before its PTY opened")),
      );
      channel.on("data", (bytes) => {
        frames.push(bytes, (message) => {
          if (message.type === "hello") {
            if (message.build !== build || message.validationSlots !== undefined) {
              reject(new Error("expected a compatible daemon with no validation asset"));
              return;
            }
            channel.write(
              remoteFrame({
                type: "open",
                id: "legacy-busy-shell",
                request: 1,
                cols: 80,
                rows: 24,
                reattach: false,
                profile: "f".repeat(32),
              }),
            );
          }
          if (message.type === "open-result" && message.state === "live") resolve();
          else if (message.type === "error") reject(new Error("legacy fixture refused its PTY"));
        });
      });
      channel.write(remoteFrame({ type: "hello", build }));
    });
  } finally {
    if (!channel.closed) {
      const closed = once(channel, "close");
      channel.destroy();
      await closed;
    }
  }
}
