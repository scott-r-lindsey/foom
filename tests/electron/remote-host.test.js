const { remoteFixturePrompt } = require("./agent-isolation.js");
const { colorQueryFixture, oscColor } = require("./color-query-fixture.js");
const { evidencePath } = require("../helpers/evidence.js");
const { test } = require("./test-shard.js");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { appendFileSync } = require("node:fs");
const { once, EventEmitter } = require("node:events");
const { createConnection } = require("node:net");
const { createHash } = require("node:crypto");
const {
  chmod,
  mkdir,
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
const { deadline, expect } = require("./test-policy.js");
const {
  evaluateSettings,
  boardPage,
  confirmationPage,
  fixtureCleanup,
  launchApp,
  openSettingsScreen,
  escapeSettingsScreen,
  removeAfterApps,
  stopSession,
  quitAndWait,
} = require("./harness.js");
const { auditProcesses } = require("./process-audit.js");

async function installPermissionFixture(bin) {
  await writeFile(
    path.join(bin, "codex"),
    `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === '--version') console.log('codex-cli 0.167.0');
else if (args[0] === '--help') console.log('--sandbox --ask-for-approval -c');
else {
  console.log('PERMISSION_RECOVERY:' + (args.includes('--sandbox') ? args[args.indexOf('--sandbox') + 1] : 'default'));
  process.stdout.write('$ ');
  process.stdin.resume();
}
`,
    { mode: 0o700 },
  );
}

test("re-enrolling a host discards its Full access approval", {
  skip: process.platform === "win32",
  timeout: deadline(45000),
}, async (context) => {
  const fixture = await remoteFixture(context);
  const { bin, remoteHome } = fixture;
  await installPermissionFixture(bin);
  const original = path.join(remoteHome, "code");
  const replacement = path.join(remoteHome, "replacement");
  await mkdir(original, { mode: 0o700 });
  await mkdir(replacement, { mode: 0o700 });
  const { app, page } = await remoteApp(context, fixture);
  const host = "fixture-cloud";
  const enroll = (codeFolder) =>
    evaluateSettings(page, (input) => window.desktop.hosts(input), {
      action: "add",
      host,
      codeFolder,
    });
  assert.equal((await enroll(original)).result.ok, true);
  await evaluateSettings(page, () => window.desktop.saveSetup({ agents: { codex: true } }));
  await evaluateSettings(page, () =>
    window.desktop.saveSetup({
      agentPermissions: { global: { codex: { level: "ask" } } },
    }),
  );
  const pending = evaluateSettings(
    page,
    (scope) =>
      window.desktop.saveSetup({
        agentPermissions: { [scope]: { codex: { level: "full" } } },
      }),
    `host:${host}`,
  );
  const disclosure = await confirmationPage(app, "Allow Full access for Codex?");
  const checked = await evaluateSettings(page, (input) => window.desktop.hosts(input), {
    action: "preflight",
    host,
    codeFolder: original,
  });
  assert.ok(checked.preflight);
  assert.equal(checked.preflightSaveFailed, undefined);
  await disclosure.getByRole("button", { name: "Allow Full access", exact: true }).click();
  const approved = await pending;
  assert.ok(approved.settings.registeredHosts.find((entry) => entry.host === host)?.observation);
  assert.equal(approved.settings.agentPermissions[`host:${host}`].codex.level, "full");

  const removed = await evaluateSettings(
    page,
    (host) => window.desktop.hosts({ action: "remove", host }),
    host,
  );
  assert.deepEqual(removed.hosts, []);
  assert.equal((await enroll(replacement)).result.ok, true);
  const { settings } = await page.evaluate(() => window.desktop.setupState());
  assert.equal(settings.agentPermissions[`host:${host}`], undefined);
  assert.equal(settings.agentPermissions.global.codex.level, "ask");
  const { terminalId } = await page.evaluate(
    (host) => window.desktop.sidebarCommand({ kind: "machine-launch", host, run: "codex" }),
    host,
  );
  const row = (await page.evaluate(() => window.desktop.workspace())).terminals.find(
    (entry) => entry.id === terminalId,
  );
  assert.equal(row?.permissionLevel, "ask");
  assert.equal(row?.bypass, false);
  await expect
    .poll(() => page.evaluate((id) => window.desktop.tail(id, 20), terminalId))
    .toContain("PERMISSION_RECOVERY:workspace-write");
});

test("remote machine recovery preserves the daemon's permission labels and bypass warning", {
  skip: process.platform === "win32",
  timeout: deadline(45000),
}, async (context) => {
  const fixture = await remoteFixture(context);
  const { bin, remoteHome, cleanup, closeDaemon, socket, manifest } = fixture;
  const codeFolder = path.join(remoteHome, "code");
  await mkdir(codeFolder, { mode: 0o700 });
  const origin = "https://example.test/fixture.git";
  const directory = `repository-${createHash("sha256").update(origin).digest("hex").slice(0, 24)}`;
  const repository = path.join(codeFolder, directory);
  const worktree = `/foom-remote/${createHash("sha256")
    .update(JSON.stringify(["fixture-cloud", repository]))
    .digest("hex")}`;
  await mkdir(repository, { mode: 0o700 });
  await writeFile(
    path.join(bin, "git"),
    `#!${process.execPath}
const args = process.argv.slice(2).filter(arg => arg !== '--no-optional-locks');
if (args[0] === '--version') console.log('git version 2.49.0');
else if (process.cwd() !== ${JSON.stringify(repository)}) process.exit(1);
else if (args[0] === 'config') console.log(${JSON.stringify(origin)});
else if (args.includes('--show-toplevel')) console.log(process.cwd());
else if (args.includes('--verify')) console.log('a'.repeat(40));
else if (args[0] !== 'status') process.exit(1);
`,
    { mode: 0o700 },
  );
  await installPermissionFixture(bin);
  const { app, page, profilePath, profileTag, hubHome } = await remoteApp(context, fixture);
  await evaluateSettings(page, () => window.desktop.saveSetup({ agents: { codex: true } }));
  const enrolled = await evaluateSettings(
    page,
    (folder) => window.desktop.hosts({ action: "add", host: "fixture-cloud", codeFolder: folder }),
    codeFolder,
  );
  assert.equal(enrolled.result.ok, true);
  const save = (level) =>
    evaluateSettings(
      page,
      (choice) => window.desktop.saveSetup({ agentPermissions: { global: { codex: choice } } }),
      level ? { level } : null,
    );
  const launch = async (sandbox) => {
    const { terminalId } = await page.evaluate(() =>
      window.desktop.sidebarCommand({
        kind: "machine-launch",
        host: "fixture-cloud",
        run: "codex",
      }),
    );
    await expect
      .poll(() => page.evaluate((id) => window.desktop.tail(id, 20), terminalId))
      .toContain(`PERMISSION_RECOVERY:${sandbox}`);
    return terminalId;
  };
  await save("workspace");
  const workspace = await launch("workspace-write");
  const pending = save("full");
  const disclosure = await confirmationPage(app, "Allow Full access for Codex?");
  await disclosure.getByRole("button", { name: "Allow Full access", exact: true }).click();
  await pending;
  const full = await launch("danger-full-access");
  await save(null);
  const clone = await hostChannel(
    socket,
    manifest.sha256,
    "recovered-clone",
    cleanup,
    80,
    24,
    false,
    profileTag,
    {
      human: true,
      context: { repository, worktree, agent: "codex", branch: "Main checkout" },
      machine: {
        agent: "codex",
        codeFolder,
        permissionLevel: "full",
        repository: { directory, origin },
      },
    },
  );
  assert.equal(clone.opened.state, "live");
  assert.ok(
    (await clone.ask({ type: "tail", lines: 20 })).lines
      .join("\n")
      .includes("PERMISSION_RECOVERY:danger-full-access"),
  );
  clone.close();
  const defaultClone = await hostChannel(
    socket,
    manifest.sha256,
    "default-clone",
    cleanup,
    80,
    24,
    false,
    profileTag,
    {
      human: true,
      context: { repository, worktree, agent: "codex", branch: "Main checkout" },
      machine: { agent: "codex", codeFolder, repository: { directory, origin } },
    },
  );
  assert.equal(defaultClone.opened.state, "live");
  defaultClone.close();
  const invalidReviewer = await hostChannel(
    socket,
    manifest.sha256,
    "invalid-reviewer",
    cleanup,
    80,
    24,
    false,
    profileTag,
    {
      human: true,
      context: { repository, worktree, agent: "codex", branch: "Main checkout", reviewer: true },
      machine: {
        agent: "codex",
        codeFolder,
        permissionLevel: "full",
        repository: { directory, origin },
      },
    },
  );
  assert.equal(invalidReviewer.opened.state, "live");
  invalidReviewer.close();
  await quitAndWait(app, async () => {
    await app.evaluate(({ app }) => app.quit());
    await (await confirmationPage(app)).getByRole("button", { name: "Stop all and quit" }).click();
  });
  // Simulate loss of the hub's session file while the daemon retains both PTYs.
  await rm(path.join(profilePath, "sessions.json"));
  const restarted = await launchApp(context, {
    fixture: "restored",
    home: hubHome,
    env: { PATH: bin, SSH_AUTH_SOCK: "" },
    args: [`--user-data-dir=${profilePath}`, "--remote-shell-spike=fixture-cloud"],
  }).finally(() => {
    cleanup.apps.splice(cleanup.apps.indexOf(closeDaemon), 1);
    cleanup.apps.push(closeDaemon);
  });
  const restored = await boardPage(restarted);
  for (const [id, level, bypass] of [
    [workspace, "workspace", false],
    [full, "full", true],
  ]) {
    await expect
      .poll(() =>
        restored.evaluate(async (id) => {
          const row = (await window.desktop.workspace()).terminals.find((row) => row.id === id);
          return row && [row.permissionLevel, row.bypass, row.dormant, row.exited];
        }, id),
      )
      .toEqual([level, bypass, false, false]);
  }
  await expect
    .poll(() =>
      restored.evaluate(async () => {
        const row = (await window.desktop.workspace()).terminals.find(
          (row) => row.id === "recovered-clone",
        );
        return (
          row && [row.kind, row.permissionLevel, row.bypass, row.branch, row.dormant, row.exited]
        );
      }),
    )
    .toEqual(["agent", "full", true, "Main checkout", false, false]);
  await expect
    .poll(() =>
      restored.evaluate(async () => {
        const row = (await window.desktop.workspace()).terminals.find(
          (row) => row.id === "default-clone",
        );
        return row && [row.kind, row.permissionLevel ?? null, row.branch, row.dormant, row.exited];
      }),
    )
    .toEqual(["agent", null, "Main checkout", false, false]);
  const recoveredClone = restored.locator(".session-entry").filter({
    has: restored.locator('[data-drag-session="recovered-clone"]'),
  });
  await expect(recoveredClone.locator('[data-drag-session="recovered-clone"]')).toBeVisible();
  await expect(restored.getByText("Worktree removed", { exact: false })).toHaveCount(0);
  await recoveredClone
    .locator(":scope > .board-row")
    .getByRole("button", { name: /^Actions for/ })
    .click();
  await expect(restored.getByRole("menuitem", { name: "Stop Codex" })).toBeVisible();
  await expect(restored.getByRole("menuitem", { name: "Make orchestrator…" })).toHaveCount(0);
  await restored.keyboard.press("Escape");
  await expect(restored.locator(".board-row .session-bypass")).toHaveText(["◇ Bypass", "◇ Bypass"]);
  await stopSession(restored, "recovered-clone");
  await recoveredClone
    .locator(":scope > .board-row")
    .getByRole("button", { name: /^Actions for/ })
    .click();
  await expect(restored.getByRole("menuitem", { name: "Close", exact: true })).toBeVisible();
  await expect(restored.getByRole("menuitem", { name: "New conversation here" })).toHaveCount(0);
  await assert.rejects(
    restored.evaluate(() =>
      window.desktop.sidebarCommand({ kind: "new-conversation", id: "recovered-clone" }),
    ),
  );
  await restored.getByRole("menuitem", { name: "Close", exact: true }).click();
  await expect(recoveredClone).toHaveCount(0);
  await quitAndWait(restarted, async () => {
    await restarted.evaluate(({ app }) => app.quit());
    await (await confirmationPage(restarted, /^Quit with \d+ terminals? running\?$/))
      .getByRole("button", { name: "Stop all and quit" })
      .click();
  });
  const saved = JSON.parse(await readFile(path.join(profilePath, "sessions.json"), "utf8"));
  assert.ok(saved.some(({ id }) => id === "default-clone"));
  assert.ok(saved.every(({ id }) => id !== "invalid-reviewer"));
});

test("Machines menu agent image paste survives SSH reconnect and cleans up on Stop", {
  skip: process.platform === "win32",
  timeout: deadline(45000),
}, async (context) => {
  const fixture = await remoteFixture(context);
  const { bin, remoteHome, root, sshLog } = fixture;
  const input = path.join(remoteHome, "fixture-agent-input");
  const codeFolder = path.join(remoteHome, "code");
  await mkdir(codeFolder, { mode: 0o700 });
  await symlink(process.execPath, path.join(bin, "node"));
  await writeFile(
    path.join(bin, "agy"),
    `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv[2] === '--version') console.log('1.5.16');
else if (process.argv[2] === '--help') console.log('--prompt-interactive');
else if (process.argv[2] === 'plugin' && process.argv[3] === 'list') console.log('[]');
else {
  fs.writeFileSync(${JSON.stringify(input)}, '');
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdout.write('\\x1b[?2004hMACHINE_IMAGE_READY\\r\\n');
  process.stdin.on('data', data => fs.appendFileSync(${JSON.stringify(input)}, data));
}
`,
    { mode: 0o700 },
  );
  const { app, page } = await remoteApp(context, fixture);
  const enrolled = await evaluateSettings(
    page,
    (codeFolder) => window.desktop.hosts({ action: "add", host: "fixture-cloud", codeFolder }),
    codeFolder,
  );
  assert.equal(enrolled.result.ok, true);
  await page.getByRole("button", { name: "Actions for fixture-cloud", exact: true }).click();
  await page.getByRole("menuitem", { name: "New Antigravity", exact: true }).click();
  const terminal = page.locator(".terminal-tile");
  await expect(terminal.locator(".xterm-rows")).toContainText("MACHINE_IMAGE_READY");
  const id = await page.evaluate(
    async () =>
      (await window.desktop.workspace()).terminals.find((row) => row.machine && row.agent === "agy")
        ?.id,
  );
  assert.ok(id);

  await app.evaluate(async ({ clipboard, ClipboardItem }) => {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAeklEQVR4nO3RwQkAMAwDsey/dDpEH6L0wAPo8OzO0/OCArSgAC0oQAsK0IICtKAALShACwrQggK0oAAtKEALCtCCArSgAC0oQAtuAzzh+wu4oAAtKEALCtCCArSgAC0oQAsK0IICtKAALShACwrQggK0oAAtKEALPg84Qafh0lRgkoQAAAAASUVORK5CYII=",
      "base64",
    );
    await clipboard.write([new ClipboardItem({ "image/png": new Blob([png]) })]);
  });
  const pressPaste = async () => {
    await terminal.locator(".xterm-helper-textarea").focus();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+V" : "Control+V");
  };
  const paste = async (count) => {
    const end = "\x1b[201~";
    await pressPaste();
    await expect
      .poll(async () => {
        const [error] = await terminal.locator(".tile-paste-result").allTextContents();
        return error || (await readFile(input, "utf8")).split(end).length - 1;
      })
      .toBe(count);
    const [prefix, ...batches] = (await readFile(input, "utf8")).split("\x1b[200~");
    assert.equal(prefix, "");
    assert.equal(batches.length, count);
    const reference = batches.at(-1);
    assert.ok(reference.endsWith(end));
    const match = /^\[pasted image '([^'\p{Cc}]+)'\] $/u.exec(reference.slice(0, -end.length));
    assert.ok(match, "Paste must send one bracketed reference with no Enter");
    const file = match[1];
    assert.equal(path.dirname(path.dirname(file)), path.join(remoteHome, ".foom-host/images"));
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await readFile(file)).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    return file;
  };
  const first = await paste(1);
  const owners = await fixture.sshOwners(id);
  assert.equal(owners.length, 1);
  await page.evaluate((terminalId) => {
    window.machineImageReplayed = false;
    const unsubscribe = window.desktop.onData((id) => {
      if (id !== terminalId) return;
      window.machineImageReplayed = true;
      unsubscribe();
    });
  }, id);
  const offline = path.join(root, "offline");
  await writeFile(offline, "offline");
  process.kill(owners[0], "SIGTERM");
  await expect.poll(() => readFile(sshLog, "utf8")).toContain("fixture offline request");
  await pressPaste();
  await expect(terminal.locator(".tile-paste-result")).toHaveText(
    "Unable to paste clipboard contents.",
  );
  await rm(offline);
  await expect.poll(() => fixture.sshOwners(id)).toHaveLength(2);
  await page.waitForFunction(() => window.machineImageReplayed);
  await expect(terminal.locator(".xterm-rows")).toContainText("MACHINE_IMAGE_READY");
  const second = await paste(2);
  assert.notEqual(second, first);
  await stat(first);
  await stopSession(page, id);
  await expect
    .poll(async () => {
      try {
        await stat(path.dirname(first));
        return true;
      } catch (error) {
        if (error.code === "ENOENT") return false;
        throw error;
      }
    })
    .toBe(false);
});

test("remote host fixture checks preflight failures and enrolls an incomplete code folder", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const fixture = await remoteFixture(context);
  const { remoteHome } = fixture;
  const { page } = await remoteApp(context, fixture);
  const failures = [
    ["fixture-unreachable", "ssh", "unreachable", "SSH", "Host unreachable"],
    ["fixture-unsupported", "platform", "unsupported", "Platform", "Unsupported host platform"],
    [
      "fixture-no-artifact",
      "artifact",
      "artifact-unavailable",
      "Remote daemon",
      "Unavailable in this build",
    ],
  ];
  if (process.platform === "linux")
    failures.push([
      "fixture-old-libc",
      "platform",
      "libc-too-old",
      "Platform",
      "Unsupported · glibc < 2.28",
    ]);
  for (const [host, row, reason] of failures) {
    const checked = await evaluateSettings(
      page,
      ({ host, codeFolder }) =>
        window.desktop.hosts({ action: "draft-preflight", host, codeFolder }),
      { host, codeFolder: path.join(remoteHome, "code") },
    );
    assert.deepEqual(checked.preflight[row], { state: "fail", reason });
    if (row !== "ssh") assert.deepEqual(checked.preflight.ssh, { state: "pass" });
    if (row === "artifact") assert.deepEqual(checked.preflight.platform, { state: "pass" });
    assert.equal(Object.hasOwn(checked, "output"), false);
    assert.ok(!JSON.stringify(checked).includes("private fixture"));
  }

  const settings = await openSettingsScreen(page, "hosts");
  const add = settings.locator(".host-add");
  const hostRow = (card, label) =>
    card.locator(".host-check-row").filter({ has: settings.getByText(label, { exact: true }) });
  for (const [host, row, reason, label, message] of failures) {
    await settings.getByRole("button", { name: "Add host", exact: true }).click();
    await add.getByLabel("SSH host", { exact: true }).fill(host);
    await add.getByLabel("Code folder", { exact: true }).fill("~/pending");
    await add.getByRole("button", { name: "Add host", exact: true }).click();
    const card = settings.getByRole("region", { name: host, exact: true });
    const remove = card.getByRole("button", { name: "Remove", exact: true });
    await expect(remove).toBeEnabled();
    await expect(hostRow(card, label).getByText(message, { exact: true })).toBeVisible();
    await expect(card.getByRole("region", { name: "Host check output" })).toHaveCount(0);
    if (row === "ssh") {
      const offline = await evaluateSettings(page, () => window.desktop.hosts({ action: "list" }));
      assert.equal(offline.hosts[0].codeFolder, "~/pending");
      assert.equal(offline.hosts[0].result.reason, reason);
      await expect(card.getByText("private fixture SSH output")).toHaveCount(0);
    }
    await remove.click();
    await expect(card).toHaveCount(0);
  }
  const preflight = await evaluateSettings(
    page,
    (codeFolder) =>
      window.desktop.hosts({ action: "draft-preflight", host: "fixture-cloud", codeFolder }),
    path.join(remoteHome, "code"),
  );
  assert.deepEqual(preflight.preflight.ssh, { state: "pass" });
  assert.deepEqual(preflight.preflight.platform, { state: "pass" });
  assert.deepEqual(preflight.preflight.artifact, { state: "pass" });
  assert.deepEqual(preflight.preflight.result.facts.folder, {
    state: "fail",
    reason: "folder-missing",
  });
  assert.ok(preflight.preflight.result.facts.requirements);
  assert.deepEqual(
    preflight.preflight.result.facts.tools.map(({ id, state }) => ({ id, state })),
    [
      { id: "git", state: "missing" },
      { id: "gh", state: "missing" },
    ],
  );
  assert.ok(preflight.preflight.result.facts.agents.every(({ state }) => state === "missing"));
  await assert.rejects(stat(path.join(remoteHome, "code")), { code: "ENOENT" });
  const enrolled = await evaluateSettings(
    page,
    (codeFolder) => window.desktop.hosts({ action: "add", host: "fixture-cloud", codeFolder }),
    path.join(remoteHome, "code"),
  );
  assert.equal(enrolled.result.ok, true);
  assert.deepEqual(enrolled.hosts[0].result.facts.folder, {
    state: "fail",
    reason: "folder-missing",
  });
  await assert.rejects(stat(path.join(remoteHome, "code")), { code: "ENOENT" });
  const card = settings.getByRole("region", { name: "fixture-cloud", exact: true });
  await card.getByRole("button", { name: "Expand fixture-cloud", exact: true }).click();
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  const folder = hostRow(card, "Code folder");
  await expect(folder.getByText("Code folder does not exist", { exact: true })).toBeVisible();
  await settings.screenshot({ path: evidencePath("1005-incomplete-host.png") });
  await folder.getByRole("button", { name: "Create", exact: true }).click();
  await expect(folder.getByText("Pass · Valid", { exact: true })).toBeVisible();
  assert.ok((await stat(path.join(remoteHome, "code"))).isDirectory());
  await escapeSettingsScreen(settings);
  fixture.phase("host preflight and enrollment");
});

test("remote shell fixture copies links and confirms external browser navigation", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const fixture = await remoteFixture(context);
  const { app, page } = await remoteApp(context, fixture);
  await remoteShell(page, fixture.phase);
  // Links from fixture SSH output use the local clipboard and stubbed local browser.
  const remoteUrl = "https://remote.example.test/oauth?state=fixture";
  await app.evaluate(({ shell }) => {
    globalThis.remoteOpenedLinks = [];
    shell.openExternal = async (url) => {
      globalThis.remoteOpenedLinks.push(url);
    };
  });
  await page.evaluate(() => {
    const captureLimit = 64 * 1024;
    window.remoteLinkCapture = { data: "", bytes: 0, chunks: 0, overflow: false };
    window.stopRemoteLinkChunks = window.desktop.onData((_id, _token, data) => {
      const capture = window.remoteLinkCapture;
      capture.chunks += 1;
      const bytes = new TextEncoder().encode(data).byteLength;
      if (capture.overflow || capture.bytes + bytes > captureLimit) {
        capture.overflow = true;
        return;
      }
      capture.data += data;
      capture.bytes += bytes;
    });
  });
  const remoteLink = page.getByRole("link", { name: remoteUrl, exact: true });
  // Reproduce the old readiness false positive: the unfinished command echo
  // already contains an exact plain URL, before any OSC 8 output exists.
  const prefix = String.raw`printf '\033]8;;${remoteUrl}`;
  const suffix = String.raw`\007Remote sign in\033]8;;\007\n'; printf 'REMOTE_LINK_%s\n' READY`;
  await page.keyboard.type(prefix);
  await expect(remoteLink).toHaveCount(1);
  assert.equal(
    await page.evaluate(() => window.remoteLinkCapture.data.includes("\x1b]8;;")),
    false,
  );
  await page.keyboard.type(suffix);
  await page.keyboard.press("Enter");
  // Native typing completion does not drain the remote PTY echo/output. The
  // marker cannot occur in the echoed printf format and is rendered after OSC 8.
  await expect(page.locator(".xterm-rows")).toContainText("REMOTE_LINK_READY");
  await expect(remoteLink).toHaveCount(1);
  const echoedTarget = String.raw`${remoteUrl}\007Remote`;
  await expect(page.getByRole("link", { name: echoedTarget, exact: true })).toHaveCount(1);
  const capture = await page.evaluate((remoteUrl) => {
    window.stopRemoteLinkChunks();
    const capture = window.remoteLinkCapture;
    // Keep raw bytes only in bounded memory; diagnostics contain metadata alone.
    const metadata = {
      capturedBytes: capture.bytes,
      chunkCount: capture.chunks,
      overflow: capture.overflow,
      containsExpectedOsc: capture.data.includes(
        `\x1b]8;;${remoteUrl}\x07Remote sign in\x1b]8;;\x07`,
      ),
    };
    capture.data = "";
    return metadata;
  }, remoteUrl);
  await writeFile(evidencePath("remote-link-readiness.json"), JSON.stringify(capture, null, 2));
  // Interactive shells can redraw edited input; raw PTY echo need not be a
  // contiguous copy of the command. The executed printf's OSC bytes are exact.
  assert.equal(capture.overflow, false);
  assert.equal(capture.containsExpectedOsc, true);
  const segment = remoteLink.locator(":scope > span").first();
  await expect(segment).toBeVisible();
  const previousGrid = await page.locator(".terminal-links").getAttribute("data-grid");
  assert.ok(previousGrid);
  await segment.evaluate((element) => {
    window.remoteLinkBeforeResize = element;
  });
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/index.html")
      .setContentSize(1000, 740);
  });
  await expect(page.locator(".terminal-links")).not.toHaveAttribute("data-grid", previousGrid);
  assert.equal(await page.evaluate(() => window.remoteLinkBeforeResize.isConnected), false);
  await expect(segment).toBeVisible();
  // Segments are pointer-transparent decoration. Resolve their current geometry
  // for each trusted native gesture; the actual hit still goes to xterm.
  await segment.click({ button: "right", force: true });
  const linkMenu = page.getByRole("menu", { name: "Terminal menu", exact: true });
  await linkMenu.getByRole("menuitem", { name: "Copy link", exact: true }).click();
  assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), remoteUrl);
  await segment.click({ force: true });
  const linkConfirmation = await confirmationPage(app);
  await expect(linkConfirmation.getByRole("heading", { name: "Open this link?" })).toBeVisible();
  await linkConfirmation.getByRole("button", { name: "Open in browser", exact: true }).click();
  await expect.poll(() => app.evaluate(() => globalThis.remoteOpenedLinks)).toEqual([remoteUrl]);
  fixture.phase("link copy and external-open confirmation");
});

test("a legacy remote daemon keeps saved cursor blink off across attach and reconnect", {
  skip: process.platform === "win32",
  timeout: deadline(45000),
}, async (context) => {
  const fixture = await remoteFixture(context, { legacyCursor: true });
  const { page } = await remoteApp(context, fixture);
  await evaluateSettings(page, () => window.desktop.saveSetup({ terminalCursorBlink: false }));
  const { id } = await remoteShell(page, fixture.phase);
  const input = page.locator(".xterm-helper-textarea");
  const cursor = page.locator(".xterm-focus .xterm-cursor");
  const expectSteady = async () => {
    await input.focus();
    await expect(cursor).toHaveClass(/xterm-cursor-block/);
    await expect(cursor).not.toHaveClass(/xterm-cursor-blink/);
  };
  await expectSteady();
  const prior = await page.evaluate(() => window.remoteReplayTokens.size);
  const [sshPid] = await fixture.sshOwners(id);
  assert.ok(sshPid);
  process.kill(sshPid, "SIGTERM");
  await expect.poll(() => fixture.sshOwners(id)).toHaveLength(2);
  await expect
    .poll(() => page.evaluate(() => window.remoteReplayTokens.size))
    .toBeGreaterThan(prior);
  await page.keyboard.type("printf 'LEGACY_REPLAY_%s\\n' READY");
  await page.keyboard.press("Enter");
  await expect(page.locator(".xterm-rows")).toContainText("LEGACY_REPLAY_READY");
  await expectSteady();

  await page.keyboard.type("printf '\\033[5 q'");
  await page.keyboard.press("Enter");
  await expect(cursor).toHaveClass(/xterm-cursor-bar/);
  await expect(cursor).toHaveClass(/xterm-cursor-blink/);
  const replay = await page.evaluate(() => window.remoteReplayTokens.size);
  const [old, current] = await fixture.sshOwners(id);
  assert.equal(old, sshPid);
  assert.ok(current);
  process.kill(current, "SIGTERM");
  await expect.poll(() => fixture.sshOwners(id)).toHaveLength(3);
  await expect
    .poll(() => page.evaluate(() => window.remoteReplayTokens.size))
    .toBeGreaterThan(replay);
  await page.keyboard.type("printf 'LEGACY_OVERRIDE_%s\\n' READY");
  await page.keyboard.press("Enter");
  await expect(page.locator(".xterm-rows")).toContainText("LEGACY_OVERRIDE_READY");
  await expect(cursor).toHaveClass(/xterm-cursor-bar/);
  await expect(cursor).toHaveClass(/xterm-cursor-blink/);
});

test("remote shell fixture uploads a pinned headless host and replays the same PTY after SSH loss", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const fixture = await remoteFixture(context);
  const { manifest, remoteHome, colorProbe, daemon, pidFile } = fixture;
  const { app, page } = await remoteApp(context, fixture);
  const { id, tail } = await remoteShell(page, fixture.phase);
  // OSC 52 crosses SSH only as live fixture output; clipboard remains hub-owned.
  await evaluateSettings(page, () => window.desktop.saveSetup({ terminalClipboardWrites: true }));
  await page.keyboard.type("printf '\\033]52;c;cmVtb3RlIGNsaXBib2FyZA==\\007\\n'");
  await page.keyboard.press("Enter");
  await expect
    .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
    .toBe("remote clipboard");
  await app.evaluate(({ clipboard }) => clipboard.writeText("remote replay sentinel"));
  const pid = await preparePersistentShell(page, fixture, tail);
  const colorRecord = `${fixture.colorRecord}.${pid}`;
  // Retain a snapshot above the view high-water mark. The remote owner must
  // account for reset bytes too, or the first replay ACK would be rejected and
  // subsequent output would stay paused.
  await page.keyboard.type(
    "i=0; while [ \"$i\" -lt 5000 ]; do printf '%079d\\n' 0; i=$((i+1)); done; printf 'LARGE_REPLAY_%s\\n' READY",
  );
  await page.keyboard.press("Enter");
  // Rendering is the producer barrier. Check the SSH ownership trace below as
  // well: an unsolicited reconnect before the deliberate loss must still fail.
  await expect(page.locator(".xterm-rows")).toContainText("LARGE_REPLAY_READY");
  fixture.phase("large replay preparation");
  const installed = path.join(
    remoteHome,
    ".foom-host",
    manifest.version,
    manifest.sha256,
    "foom-host",
  );
  assert.equal(
    createHash("sha256")
      .update(await readFile(installed))
      .digest("hex"),
    manifest.sha256,
  );
  assert.equal((await stat(installed)).mode & 0o777, 0o700);
  const owners = await fixture.sshOwners(id);
  assert.equal(owners.length, 1, "SSH must remain connected before the deliberate loss");
  const firstSsh = owners[0];
  assert.ok(firstSsh);
  // A warm capability check uses one bounded stream and leaves the PTY owner alone.
  const startsBefore = (await readFile(pidFile, "utf8")).trim().split("\n").length;
  const checked = await evaluateSettings(
    page,
    (codeFolder) =>
      window.desktop.hosts({
        action: "draft-preflight",
        host: "fixture-cloud",
        codeFolder,
      }),
    path.join(remoteHome, "code"),
  );
  assert.deepEqual(checked.preflight.artifact, { state: "pass" });
  const sshPids = (await readFile(pidFile, "utf8")).trim().split("\n");
  assert.equal(sshPids.length, startsBefore + 1);
  assert.notEqual(Number(sshPids.at(-1)), firstSsh);
  assert.deepEqual(await fixture.sshOwners(id), [firstSsh]);
  fixture.phase("artifact verification and management connection");
  const priorTokens = await page.evaluate(() => window.remoteReplayTokens.size);
  assert.ok(priorTokens > 0);
  appendFileSync(
    fixture.traceFile,
    `${JSON.stringify({ at: Date.now(), kind: "intentional-loss", id, pid: firstSsh })}\n`,
  );
  process.kill(firstSsh, "SIGTERM");
  await expect.poll(() => fixture.sshOwners(id)).toHaveLength(2);
  await expect
    .poll(() => page.evaluate(() => window.remoteReplayTokens.size))
    .toBeGreaterThan(priorTokens);
  fixture.phase("SSH loss and reconnect");
  // Snapshot/live output is rendered through the existing sandboxed tile bridge.
  await expect(page.locator(".xterm-rows")).toContainText("LARGE_REPLAY_READY");
  assert.equal(
    await app.evaluate(({ clipboard }) => clipboard.readText()),
    "remote replay sentinel",
  );

  await page.keyboard.type('printf \'RECONNECTED:%s:%s\\n\' "$persist" "$$"');
  await page.keyboard.press("Enter");
  await expect.poll(tail).toContain(`RECONNECTED:STILL_ALIVE:${pid}`);
  await page.keyboard.type("printf 'REATTACHED_MASK:'; umask");
  await page.keyboard.press("Enter");
  await expect.poll(tail).toMatch(/REATTACHED_MASK:0*27(?:\n|\r|$)/);
  await page.keyboard.type(`'${colorProbe}'`);
  await page.keyboard.press("Enter");
  await expect
    .poll(async () => JSON.parse(await readFile(colorRecord, "utf8")))
    .toContain(oscColor(11, "#123456"));
  assert.equal(daemon.exitCode, null);
  fixture.phase("SSH loss, replay and live input");
  await page.screenshot({ path: evidencePath("remote-host.png") });
});

test("remote shell fixture restores profile sessions and palettes after hub restart", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const fixture = await remoteFixture(context);
  const { bin, remoteHome, cleanup, manifest, socket, closeDaemon, colorProbe, daemon } = fixture;
  const { app, page, profilePath, profileTag, hubHome } = await remoteApp(context, fixture);
  // Enrollment is a precondition here; its failure/UI coverage has its own case.
  await mkdir(path.join(remoteHome, "code"), { mode: 0o700 });
  await evaluateSettings(
    page,
    (codeFolder) =>
      window.desktop.hosts({
        action: "add",
        host: "fixture-cloud",
        codeFolder,
      }),
    path.join(remoteHome, "code"),
  );
  const { id, tail } = await remoteShell(page, fixture.phase);
  // Keep the saved terminal palette different from the interface/native default.
  await evaluateSettings(page, () => window.desktop.saveSetup({ interfaceTheme: "eclipse-light" }));
  const pid = await preparePersistentShell(page, fixture, tail);
  const colorRecord = `${fixture.colorRecord}.${pid}`;
  await quitAndWait(app, async () => {
    await app.evaluate(({ app }) => app.quit());
    await (await confirmationPage(app)).getByRole("button", { name: "Stop all and quit" }).click();
  });
  // Hub quit disconnects without terminating the daemon or its shell.
  assert.equal(daemon.exitCode, null);
  const retained = await hostChannel(
    socket,
    manifest.sha256,
    id,
    cleanup,
    80,
    24,
    true,
    profileTag,
  );
  try {
    await retained.ask({
      type: "write",
      data: 'printf \'AFTER_HUB_QUIT:%s:%s\\n\' "$persist" "$$"\r',
    });
    await expect
      .poll(async () => (await retained.ask({ type: "tail", lines: 40 })).lines.join("\n"))
      .toContain(`AFTER_HUB_QUIT:STILL_ALIVE:${pid}`);
  } finally {
    retained.close();
  }
  fixture.phase("hub quit and retained PTY");
  const recovered = await hostChannel(
    socket,
    manifest.sha256,
    "lost-profile-write",
    cleanup,
    80,
    24,
    false,
    profileTag,
  );
  const recoveredPid = await hostShellPid(recovered, "RECOVERED_SCREEN");
  recovered.close();
  fixture.phase("recovery preparation");
  const restarted = await launchApp(context, {
    fixture: "restored",
    restoreFixture: { holdDiscovery: "stalled" },
    home: hubHome,
    env: { PATH: bin, SSH_AUTH_SOCK: "" },
    args: [`--user-data-dir=${profilePath}`, "--remote-shell-spike=fixture-cloud"],
  }).finally(() => {
    cleanup.apps.splice(cleanup.apps.indexOf(closeDaemon), 1);
    cleanup.apps.push(closeDaemon);
  });
  const restored = await boardPage(restarted);
  const restoredSettings = await restored.evaluate(
    async () => (await window.desktop.setupState()).settings,
  );
  assert.equal(restoredSettings.terminalTheme, "foom-dark");
  assert.equal(restoredSettings.interfaceTheme, "eclipse-light");
  // Refreshing unchanged saved settings must not erase retained application colours.
  await evaluateSettings(restored, () => window.desktop.saveSetup({ terminalTheme: "foom-dark" }));
  await expect
    .poll(async () =>
      (await restored.evaluate(() => window.desktop.workspace())).terminals
        .filter((row) => !row.dormant && !row.exited)
        .map((row) => row.id)
        .sort(),
    )
    .toEqual([id, "lost-profile-write"].sort());
  // Both PTYs are attached while the other host is still discovering sessions.
  assert.equal(await restarted.evaluate(() => globalThis.restoreFixture.discoveryWaiting), true);
  assert.equal(await restarted.evaluate(() => globalThis.restoreFixture.completed), false);
  await restarted.evaluate(() => globalThis.restoreFixture.release());
  await expect(
    restored
      .locator(".terminal-tile")
      .filter({ hasText: "AFTER_HUB_QUIT:STILL_ALIVE:" })
      .locator(".xterm-helper-textarea"),
  ).toBeEditable();
  await writeFile(colorRecord, JSON.stringify("pending"));
  await restored.evaluate(({ id, command }) => window.desktop.input(id, command), {
    id,
    command: `'${colorProbe}'\r`,
  });
  // This other live PTY has a different startup palette. Its reply used to
  // overwrite the first shell's shared record and impersonate its result.
  const recoveredColors = `${fixture.colorRecord}.${recoveredPid}`;
  await writeFile(recoveredColors, JSON.stringify("pending"));
  await restored.evaluate(({ command }) => window.desktop.input("lost-profile-write", command), {
    command: `'${colorProbe}'\r`,
  });
  await expect
    .poll(async () => JSON.parse(await readFile(recoveredColors, "utf8")))
    .toContain(
      oscColor(
        11,
        require("../../build/shared/terminal-themes.js").terminalThemes["foom-light"].background,
      ),
    );
  await expect
    .poll(async () => JSON.parse(await readFile(colorRecord, "utf8")))
    .toContain(oscColor(11, "#123456"));
  const recoveredRow = (await restored.evaluate(() => window.desktop.workspace())).terminals.find(
    (row) => row.id === "lost-profile-write",
  );
  assert.equal(recoveredRow.orchestration, undefined);
  await expect(restored.locator(".terminal-tile[data-kind='shell']")).toHaveCount(2);
  await expect
    .poll(async () =>
      (await restored.evaluate(() => window.desktop.tail("lost-profile-write", 40))).join("\n"),
    )
    .toContain("RECOVERED_SCREEN");
  fixture.phase("hub restart and session replay");
  await quitAndWait(restarted, async () => {
    await restarted.evaluate(({ app }) => app.quit());
    await (await confirmationPage(restarted, /^Quit with \d+ terminals? running\?$/))
      .getByRole("button", { name: "Stop all and quit" })
      .click();
  });
  assert.equal(daemon.exitCode, null);
});

test("remote host fixture confirms foreign-session cleanup and copies host details", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const fixture = await remoteFixture(context);
  const { remoteHome, socket, manifest, cleanup } = fixture;
  const { app: restarted, page: restored } = await remoteApp(context, fixture);
  await mkdir(path.join(remoteHome, "code"), { mode: 0o700 });
  const enrolled = await evaluateSettings(
    restored,
    (codeFolder) =>
      window.desktop.hosts({
        action: "add",
        host: "fixture-cloud",
        codeFolder,
      }),
    path.join(remoteHome, "code"),
  );
  assert.equal(enrolled.result.ok, true);
  const { id } = await remoteShell(restored, fixture.phase);
  const foreign = await hostChannel(socket, manifest.sha256, "legacy-foreign", cleanup);
  foreign.close();
  fixture.phase("registered host and foreign session ready");
  const settings = await openSettingsScreen(restored, "hosts");
  await settings.getByRole("button", { name: "Expand fixture-cloud", exact: true }).click();
  await settings.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await expect(
    settings.getByRole("button", { name: "Check capabilities", exact: true }),
  ).toBeEnabled();
  await settings.locator(".host-details > summary").click();
  await expect(settings.getByText("Other profiles or untagged: 1", { exact: true })).toBeVisible();
  await settings.getByRole("button", { name: "Copy host alias", exact: true }).click();
  await expect
    .poll(() => restarted.evaluate(({ clipboard }) => clipboard.readText()))
    .toBe("fixture-cloud");
  const codeCopy = settings.getByRole("button", { name: "Copy code folder", exact: true });
  await codeCopy.click();
  await expect
    .poll(() => restarted.evaluate(({ clipboard }) => clipboard.readText()))
    .toBe(path.join(remoteHome, "code"));
  await settings.screenshot({
    path: evidencePath("960-settings-hosts.png"),
    animations: "disabled",
  });
  for (const theme of ["eclipse-light", "eclipse-dark"]) {
    await evaluateSettings(
      restored,
      (interfaceTheme) => window.desktop.saveSetup({ interfaceTheme }),
      theme,
    );
    await settings.screenshot({ path: evidencePath(`757-hosts-${theme}.png`) });
  }
  await settings.getByRole("button", { name: "End…", exact: true }).click();
  const endDialog = await confirmationPage(restarted, "End remote sessions?");
  await expect(endDialog.getByRole("heading", { name: "End remote sessions?" })).toBeVisible();
  await endDialog.screenshot({ path: evidencePath("757-end-confirmation.png") });
  await endDialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(settings.getByText("Other profiles or untagged: 1", { exact: true })).toBeVisible();
  await settings.getByRole("button", { name: "End…", exact: true }).click();
  await (await confirmationPage(restarted, "End remote sessions?"))
    .getByRole("button", { name: "End sessions", exact: true })
    .click();
  await expect(settings.getByText("Other profiles or untagged: 0", { exact: true })).toBeVisible();
  const ended = await hostChannel(socket, manifest.sha256, "legacy-foreign", cleanup, 80, 24, true);
  assert.equal(ended.opened.state, "gone");
  ended.close();
  assert.ok(
    (await restored.evaluate(() => window.desktop.workspace())).terminals.some(
      (row) => row.id === id && !row.exited,
    ),
  );
  await quitAndWait(restarted, async () => {
    await restarted.evaluate(({ app }) => app.quit());
    await (await confirmationPage(restarted, /^Quit with \d+ terminals? running\?$/))
      .getByRole("button", { name: "Stop all and quit" })
      .click();
  });
  fixture.phase("Settings and foreign-session cleanup");
});

test("remote host fixture supplies startup palettes and refuses absent session reattachment", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const fixture = await remoteFixture(context);
  const { socket, manifest, cleanup } = fixture;
  // No hub/theme-update round trip: first-action queries must use open's
  // palette even when the acknowledgement has not reached any hub yet.
  const { terminalThemes } = require("../../build/shared/terminal-themes.js");
  for (const name of ["foom-dark", "foom-light"]) {
    const theme = terminalThemes[name];
    const peer = await hostChannel(
      socket,
      manifest.sha256,
      `startup-${name}`,
      cleanup,
      80,
      24,
      false,
      "f".repeat(32),
      { dark: name === "foom-dark", theme },
    );
    const pid = await hostShellPid(peer);
    const colorRecord = `${fixture.colorRecord}.${pid}`;
    await expect
      .poll(async () => JSON.parse(await readFile(colorRecord, "utf8")))
      .toContain(oscColor(11, theme.background));
    const colors = JSON.parse(await readFile(colorRecord, "utf8"));
    assert.ok(colors.includes(oscColor(10, theme.foreground)));
    await peer.ask({ type: "kill" });
    peer.close();
  }
  const gone = await hostChannel(socket, manifest.sha256, "never-created", cleanup, 80, 24, true);
  assert.equal(gone.opened.state, "gone");
  gone.close();
  fixture.phase("startup palettes and absent-session reattach");
});

test("remote host fixture bounds oversized replay while retaining history and live PTY state", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const fixture = await remoteFixture(context);
  const { root, socket, manifest, cleanup } = fixture;
  await wideReplay(root, socket, manifest.sha256, cleanup);
  fixture.phase("oversized headless replay");
});

async function remoteResizeFixture(context) {
  const fixture = await remoteFixture(context);
  const { remoteHome } = fixture;
  const { app, page } = await remoteApp(context, fixture);
  const enrolled = await evaluateSettings(
    page,
    (codeFolder) => window.desktop.hosts({ action: "add", host: "fixture-cloud", codeFolder }),
    remoteHome,
  );
  assert.equal(enrolled.result.ok, true);
  await page.evaluate(() => window.desktop.sidebarCommand({ kind: "home-shell" }));
  await page.locator(".board-row[data-kind='shell']").click();
  const id = (await page.evaluate(() => window.desktop.workspace())).terminals[0].id;
  return { ...fixture, app, page, id };
}

test("remote live raw PTY writes after resize without a stale reflow suffix", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, root, id } = await remoteResizeFixture(context);
  await require("./resize-fixture.js").liveRawResize(app, page, id, root);
});

test("remote exit delivery across shrink reconciles the attached cursor row", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, root, id } = await remoteResizeFixture(context);
  const { exitResizeRace } = require("./resize-fixture.js");
  await exitResizeRace(app, page, id, root);
});

test("Forget removes an unavailable host session locally and recovers its live daemon session as human-owned", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const fixture = await remoteFixture(context);
  const { root, remoteHome, bin, cleanup, closeDaemon } = fixture;
  const { app, page, profilePath, hubHome } = await remoteApp(context, fixture);
  await mkdir(path.join(remoteHome, "code"), { mode: 0o700 });
  await evaluateSettings(
    page,
    (codeFolder) => window.desktop.hosts({ action: "add", host: "fixture-cloud", codeFolder }),
    path.join(remoteHome, "code"),
  );
  const { id } = await remoteShell(page, fixture.phase);
  await quitAndWait(app, async () => {
    await app.evaluate(({ app }) => app.quit());
    await (await confirmationPage(app)).getByRole("button", { name: "Stop all and quit" }).click();
  });
  const offline = path.join(root, "offline");
  await writeFile(offline, "offline");
  const restart = async () => {
    const app = await launchApp(context, {
      fixture: "restored",
      home: hubHome,
      env: { PATH: bin, SSH_AUTH_SOCK: "" },
      args: [`--user-data-dir=${profilePath}`, "--remote-shell-spike=fixture-cloud"],
    });
    cleanup.apps.splice(cleanup.apps.indexOf(closeDaemon), 1);
    cleanup.apps.push(closeDaemon);
    return { app, page: await boardPage(app) };
  };
  const restored = await restart();
  // Observe every read before creating the superseded-read regression. Joining
  // only the current sidebar promise cannot drain a read invalidated by refresh.
  await restored.app.evaluate(({ app, BrowserWindow }) => {
    const load = process
      .getBuiltinModule("node:module")
      .createRequire(app.getAppPath() + "/package.json");
    const { Workspace } = load("./build/main/workspace/workspace.js");
    const { Hosts } = load("./build/main/setup/hosts.js");
    const sidebar = Workspace.prototype.sidebarInventory;
    const inventory = Hosts.prototype.inventory;
    const watched = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === "app://bundle/index.html",
    );
    const pending = new Set();
    const now = Date.now;
    let offset = 0;
    const state = { held: false, armed: false, draining: false, drained: false };
    let workspace;
    let release;
    Workspace.prototype.sidebarInventory = function (...args) {
      workspace = this;
      const read = sidebar.apply(this, args);
      pending.add(read);
      void read.then(
        () => pending.delete(read),
        () => pending.delete(read),
      );
      return read;
    };
    Hosts.prototype.inventory = async function (...args) {
      if (state.armed) {
        state.armed = false;
        state.held = true;
        await new Promise((resolve) => {
          release = resolve;
        });
      }
      return inventory.apply(this, args);
    };
    globalThis.forgetSidebar = {
      boardFocused: () => watched.isFocused(),
      state,
      pending: () => pending.size,
      arm: () => {
        state.armed = true;
        workspace.refresh();
      },
      supersede: () => workspace.refresh(),
      expireBackoff: () => {
        offset += 5 * 60_000 + 1;
        Date.now = () => now() + offset;
      },
      release: () => release(),
      drain: async () => {
        state.draining = true;
        while (pending.size) await Promise.allSettled([...pending]);
        state.drained = true;
      },
      restore: () => {
        Date.now = now;
        Workspace.prototype.sidebarInventory = sidebar;
        Hosts.prototype.inventory = inventory;
        delete globalThis.forgetSidebar;
      },
    };
  });
  await restored.page.evaluate(() => window.desktop.sidebarInventory());
  await restored.app.evaluate(() => globalThis.forgetSidebar.drain());
  await restored.app.evaluate(() => {
    globalThis.forgetSidebar.state.draining = false;
    globalThis.forgetSidebar.state.drained = false;
    globalThis.forgetSidebar.arm();
  });
  await restored.page.evaluate(() => {
    window.forgetSupersededSidebar = window.desktop.sidebarInventory();
  });
  await expect
    .poll(() => restored.app.evaluate(() => globalThis.forgetSidebar.state.held))
    .toBe(true);
  await restored.app.evaluate(() => globalThis.forgetSidebar.supersede());
  await restored.page.evaluate(() => window.desktop.sidebarInventory());
  // A newer read completed while the older one has not even dispatched SSH.
  assert.ok((await restored.app.evaluate(() => globalThis.forgetSidebar.pending())) > 0);
  await expect
    .poll(
      async () =>
        (await restored.page.evaluate(() => window.desktop.workspace())).terminals.find(
          (row) => row.id === id,
        )?.dormant,
    )
    .toBe(true);
  const row = restored.page
    .locator(".board-row")
    .filter({ hasText: "Unavailable" })
    .filter({ hasText: "Shell" });
  await expect(row).toHaveCount(1);
  await row.getByRole("button", { name: /Actions for/ }).click();
  await restored.page.getByRole("menuitem", { name: "Forget…" }).click();
  const dialog = await confirmationPage(restored.app);
  await expect(dialog.getByText(/remote process may still be running/)).toBeVisible();
  await dialog.screenshot({ path: evidencePath("1114-forget-session.png") });
  const settling = restored.app.evaluate(() => globalThis.forgetSidebar.drain());
  await expect
    .poll(() => restored.app.evaluate(() => globalThis.forgetSidebar.state.draining))
    .toBe(true);
  assert.equal(await restored.app.evaluate(() => globalThis.forgetSidebar.state.drained), false);
  const beforeRelease = await readFile(fixture.sshLog, "utf8");
  try {
    await restored.app.evaluate(() => {
      // The newer offline read started a cooldown before this one could dispatch.
      globalThis.forgetSidebar.expireBackoff();
      globalThis.forgetSidebar.release();
    });
    await settling;
    await restored.page.evaluate(() => window.forgetSupersededSidebar);
    assert.notEqual(await readFile(fixture.sshLog, "utf8"), beforeRelease);
    // Expire the held read's own failure too. A request caused by Forget must
    // be able to reach fixture SSH and change the log.
    await restored.app.evaluate(() => globalThis.forgetSidebar.expireBackoff());
    const before = await readFile(fixture.sshLog, "utf8");
    await dialog.getByRole("button", { name: "Forget", exact: true }).click();
    await expect
      .poll(async () =>
        (await restored.page.evaluate(() => window.desktop.workspace())).terminals.some(
          (row) => row.id === id,
        ),
      )
      .toBe(false);
    // Returning from the trusted dialog also focuses the board. Drain any
    // inventory started by that native event before checking the SSH log.
    await expect
      .poll(() => restored.app.evaluate(() => globalThis.forgetSidebar.boardFocused()))
      .toBe(true);
    await restored.app.evaluate(() => globalThis.forgetSidebar.drain());
    assert.equal(await readFile(fixture.sshLog, "utf8"), before);
  } finally {
    await restored.app.evaluate(() => globalThis.forgetSidebar.restore());
  }
  const saved = JSON.parse(await readFile(path.join(profilePath, "sessions.json"), "utf8"));
  assert.ok(!JSON.stringify(saved).includes(id));
  await quitAndWait(restored.app, () => restored.app.evaluate(({ app }) => app.quit()));
  await require("node:fs/promises").rm(offline);
  const recovered = await restart();
  await expect
    .poll(
      async () =>
        (await recovered.page.evaluate(() => window.desktop.workspace())).terminals.find(
          (row) => row.id === id,
        )?.dormant,
    )
    .toBe(false);
  const session = (await recovered.page.evaluate(() => window.desktop.workspace())).terminals.find(
    (row) => row.id === id,
  );
  assert.equal(session.exited, false);
  assert.equal(session.orchestration, undefined);
  assert.equal(fixture.daemon.exitCode, null);
  // Host removal reviews the same local dormant metadata, including when the
  // daemon is reachable and still owns the process.
  await evaluateSettings(recovered.page, () =>
    window.desktop.saveSetup({ restoreSessions: false }),
  );
  await quitAndWait(recovered.app, async () => {
    await recovered.app.evaluate(({ app }) => app.quit());
    await (await confirmationPage(recovered.app))
      .getByRole("button", { name: "Stop all and quit" })
      .click();
  });
  const dormant = await restart();
  await expect
    .poll(
      async () =>
        (await dormant.page.evaluate(() => window.desktop.workspace())).terminals.find(
          (row) => row.id === id,
        )?.dormant,
    )
    .toBe(true);
  const removal = evaluateSettings(dormant.page, () =>
    window.desktop.hosts({ action: "remove", host: "fixture-cloud" }),
  );
  const removalDialog = await confirmationPage(dormant.app, "Remove host and forget sessions?");
  await expect(
    removalDialog.getByRole("heading", { name: "Remove host and forget sessions?" }),
  ).toBeVisible();
  await expect(removalDialog.getByText("Dormant", { exact: true })).toBeVisible();
  await removalDialog.screenshot({ path: evidencePath("1114-remove-host.png") });
  await removalDialog.getByRole("button", { name: "Remove and forget" }).click();
  assert.deepEqual((await removal).hosts, []);
  await expect
    .poll(async () =>
      (await dormant.page.evaluate(() => window.desktop.workspace())).terminals.some(
        (row) => row.id === id,
      ),
    )
    .toBe(false);
  assert.equal(fixture.daemon.exitCode, null);
});

test("startup honors manual Resume, Restart and Close while remote discovery is pending", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const fixture = await remoteFixture(context);
  const { bin, remoteHome, cleanup, manifest, socket, closeDaemon } = fixture;
  const { app, page, profilePath, profileTag, hubHome } = await remoteApp(context, fixture);
  const launches = path.join(bin, "agent-launches");
  await writeFile(
    path.join(bin, "claude"),
    `#!${process.execPath}
if (process.argv[2] === "--version") { console.log("2.1.296 (Claude Code)"); process.exit(0); }
if (process.argv[2] === "--help") { process.exit(0); }
require("node:fs").appendFileSync(${JSON.stringify(launches)}, "launch\\n");
process.stdin.resume();
`,
    { mode: 0o700 },
  );
  const codeFolder = path.join(remoteHome, "code");
  await mkdir(codeFolder, { mode: 0o700 });
  await evaluateSettings(
    page,
    (codeFolder) => window.desktop.hosts({ action: "add", host: "fixture-cloud", codeFolder }),
    codeFolder,
  );
  await quitAndWait(app, () => app.evaluate(({ app }) => app.quit()));

  const ids = ["saved-exited", "saved-running"];
  for (const id of ids) {
    const channel = await hostChannel(
      socket,
      manifest.sha256,
      id,
      cleanup,
      80,
      24,
      false,
      profileTag,
    );
    channel.close();
  }
  const shell = {
    agent: "shell",
    home: true,
    repository: hubHome,
    worktree: hubHome,
    branch: null,
  };
  await writeFile(
    path.join(profilePath, "sessions.json"),
    JSON.stringify([
      { ...shell, id: "saved-local", running: true },
      {
        ...shell,
        agent: "claude",
        machine: true,
        id: "saved-agent",
        conversationId: "prior",
        running: true,
      },
      ...ids.map((id) => ({
        ...shell,
        id,
        running: id === "saved-running",
        remote: true,
        placement: { kind: "remote", host: "fixture-cloud" },
      })),
    ]),
  );
  const restored = await launchApp(context, {
    fixture: "restored",
    home: hubHome,
    env: { PATH: bin, SSH_AUTH_SOCK: "" },
    args: [`--user-data-dir=${profilePath}`],
    restoreFixture: { holdDiscovery: true, holdRestart: true },
  }).finally(() => {
    cleanup.apps.splice(cleanup.apps.indexOf(closeDaemon), 1);
    cleanup.apps.push(closeDaemon);
  });
  const rows = async (board) => (await board.evaluate(() => window.desktop.workspace())).terminals;
  const faults = [];
  try {
    const board = await boardPage(restored);
    await expect
      .poll(() => restored.evaluate(() => globalThis.restoreFixture.captured))
      .toEqual(ids);
    const command = (kind, id) =>
      board.evaluate(({ kind, id }) => window.desktop.sidebarCommand({ kind, id }), { kind, id });
    // Starting rows hide these actions in the menu. Send the same command through
    // the real sidebar bridge to exercise the main process ownership check.
    await command("resume", "saved-agent");
    await expect.poll(() => readFile(launches, "utf8").catch(() => "")).toBe("launch\n");
    await command("restart", "saved-local");
    await command("close", "saved-running");
    const exitedRow = board.locator('[data-drag-session="saved-exited"]');
    await expect(exitedRow).toHaveAttribute("data-exited", "true");
    await expect(exitedRow).not.toHaveAttribute("aria-label", /Unavailable$/);
    await exitedRow.getByRole("button", { name: /^Actions for/ }).press("Enter");
    await board.getByRole("menuitem", { name: "Close", exact: true }).press("Enter");
    await expect
      .poll(async () => (await rows(board)).some(({ id }) => id === "saved-exited"))
      .toBe(false);
    const before = await rows(board);
    assert.equal(before.length, 2);
    assert.ok(before.every((row) => !row.exited));

    await restored.evaluate(() => globalThis.restoreFixture.release());
    await expect
      .poll(() => restored.evaluate(() => globalThis.restoreFixture.completed))
      .toBe(true);
    const after = await rows(board);
    if (after.some((row) => row.id === "saved-local"))
      faults.push("startup restored the old shell ID");
    if (after.find((row) => row.id === "saved-agent")?.exited)
      faults.push("startup marked the manually resumed agent exited");
    for (const id of ids)
      if (after.some((row) => row.id === id)) faults.push(`closed ${id} reappeared`);
    assert.deepEqual(faults, []);
    assert.deepEqual(
      after.map(({ id, exited }) => ({ id, exited })),
      before.map(({ id, exited }) => ({ id, exited })),
    );
    assert.equal(await readFile(launches, "utf8"), "launch\n");
  } finally {
    await restored.evaluate(() => globalThis.restoreFixture.release());
  }
});

async function remoteFixture(context, { legacyCursor = false } = {}) {
  let phaseStarted = performance.now();
  const phase = (name) => {
    const now = performance.now();
    context.diagnostic(`Remote phase: ${JSON.stringify({ name, ms: now - phaseStarted })}`);
    phaseStarted = now;
  };
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "frh-")));
  removeAfterApps(context, root);
  const cleanup = fixtureCleanup(context);
  cleanup.audit ??= await auditProcesses(context);
  // Keep the canonical socket path below the daemon's 100-byte limit even
  // under macOS's long temp prefix plus the parent-owned test-run directory.
  const remoteHome = await mkdtemp(path.join(await realpath("/tmp"), "rhh-"));
  const bin = path.join(root, "bin");
  removeAfterApps(context, remoteHome);
  await mkdir(bin, { mode: 0o700 });
  // Only explicitly required tools. No inherited PATH, real ssh, SSH material,
  // agent CLI, network, system install, or user shell startup files.
  for (const tool of [
    "sh",
    "uname",
    "gzip",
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
    "sleep",
  ]) {
    for (const directory of ["/usr/bin", "/bin"]) {
      try {
        await stat(path.join(directory, tool));
        await symlink(path.join(directory, tool), path.join(bin, tool));
        break;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  }
  const artifact = path.resolve("build/remote-host/foom-host");
  const manifest = JSON.parse(await readFile("build/remote-host/manifest.json", "utf8"));
  // The runner prepares the verified precompressed production catalog before cases.
  const pidFile = path.join(root, "ssh-pids");
  const sshLog = path.resolve(
    `test-results/remote-ssh-${context.name.replaceAll(/[^a-z0-9]/gi, "-")}.log`,
  );
  await writeFile(sshLog, "");
  const traceFile = sshLog.replace(/\.log$/, ".jsonl");
  const daemonLog = sshLog.replace(/\.log$/, ".daemon.log");
  await writeFile(traceFile, "");
  await writeFile(daemonLog, "");
  // A fixture executable accepts the daemon's login flags without loading
  // system/user login profiles or changing the controlled PATH.
  const shell = path.join(bin, "remote-shell");
  const colorRecord = path.join(root, "shell-colors.json");
  const colorProbe = path.join(bin, "color-probe");
  await writeFile(
    colorProbe,
    `#!${process.execPath}
(async () => {
${colorQueryFixture(colorRecord, true)}
const values = JSON.parse(require('node:fs').readFileSync(${JSON.stringify(colorRecord)} + '.' + process.ppid, 'utf8'));
require('node:fs').appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({ at: Date.now(), kind: 'color-reply', pid: process.pid, shellPid: process.ppid, colors: values.match(/rgb:[0-9a-f/]+/gi)?.slice(0, 4) }) + '\\n');
})().catch(() => process.exit(1));
`,
    { mode: 0o700 },
  );
  await writeFile(
    shell,
    `#!/bin/sh
if [ -t 0 ]; then "${colorProbe}"; fi
${remoteFixturePrompt}
`,
    { mode: 0o700 },
  );
  const ssh = path.join(bin, "ssh");
  await writeFile(
    ssh,
    `#!${process.execPath}
const { spawn } = require('node:child_process');
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
const split = args.indexOf('--');
if (split < 0 || !['fixture-cloud', 'fixture-unreachable', 'fixture-unsupported', 'fixture-no-artifact', 'fixture-old-libc'].includes(args[split + 1])) process.exit(2);
const host = args[split + 1];
appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n');
if (require('node:fs').existsSync(${JSON.stringify(path.join(root, "offline"))})) { appendFileSync(${JSON.stringify(sshLog)}, 'fixture offline request\\n'); process.exit(255); }
if (host === 'fixture-unreachable') { process.stderr.write('private fixture SSH output'); process.exit(255); }
if (host === 'fixture-unsupported') { process.stdout.write('Plan9\\nx86_64\\n' + (args.at(-1).includes('FOOM-PROBED') ? 'FOOM-LIBC-OK\\nFOOM-PROBED\\n' : '')); process.exit(0); }
if (host === 'fixture-no-artifact') { process.stdout.write('Darwin\\n' + (process.platform === 'darwin' && process.arch === 'arm64' ? 'x86_64' : 'arm64') + '\\n' + (args.at(-1).includes('FOOM-PROBED') ? 'FOOM-LIBC-OK\\nFOOM-PROBED\\n' : '')); process.exit(0); }
if (host === 'fixture-old-libc' && args.at(-1).includes('FOOM-LIBC-TOO-OLD')) { process.stdout.write(args.at(-1).includes('FOOM-PROBED') ? 'Linux\\nx86_64\\nFOOM-LIBC-TOO-OLD\\nFOOM-PROBED\\n' : 'FOOM-LIBC-TOO-OLD\\n'); process.exit(1); }
if (args.at(-1) === 'uname -s; uname -m') { process.stdout.write(require('node:os').type() + '\\n' + (process.arch === 'x64' ? 'x86_64' : process.platform === 'darwin' ? 'arm64' : 'aarch64') + '\\n'); process.exit(0); }
appendFileSync(${JSON.stringify(sshLog)}, 'fixture ssh started\\n');
const child = spawn('/bin/sh', ['-c', 'exec ' + args.slice(split + 2).join(' ')], { env: { HOME: ${JSON.stringify(remoteHome)}, PATH: ${JSON.stringify(bin)}, SHELL: ${JSON.stringify(shell)}, LANG: 'C' }, stdio: ['pipe', 'pipe', 'pipe'] });
const { observeRemoteSsh, legacyCursorDaemon } = require(${JSON.stringify(path.resolve("tests/electron/remote-wire-fixture.js"))});
const record = observeRemoteSsh(process.stdin, child.stdout, ${JSON.stringify(traceFile)}, ${JSON.stringify(manifest.gzipSize)}, args.at(-1).includes('FOOM-PROBED'));
process.stdin.pipe(child.stdin);
if (${JSON.stringify(legacyCursor)}) child.stdout.pipe(legacyCursorDaemon()).pipe(process.stdout);
else child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
child.stdin.on('error', () => {});
process.on('SIGTERM', () => child.kill('SIGTERM'));
let diagnosticBytes = 0;
child.stderr.on('data', bytes => { const part = bytes.subarray(0, Math.max(0, 8192 - diagnosticBytes)); diagnosticBytes += part.length; appendFileSync(${JSON.stringify(sshLog)}, part); });
child.on('close', (code, signal) => { record({ kind: 'exit', code, signal }); appendFileSync(${JSON.stringify(sshLog)}, 'fixture ssh exit ' + String(code) + '\\n'); process.exit(code ?? 1); });
`,
    { mode: 0o700 },
  );
  await chmod(ssh, 0o700);

  phase("fixture files and pinned artifact");
  const daemon = spawn(
    "/bin/sh",
    ["-c", 'umask 002; exec "$@"', "fixture-daemon", artifact, "--daemon"],
    {
      env: { HOME: remoteHome, PATH: bin, SHELL: shell, LANG: "C" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  cleanup.audit.add(daemon.pid);
  let stderr = "";
  let stderrBytes = 0;
  daemon.stderr.on("data", (bytes) => {
    const part = bytes.subarray(0, Math.max(0, 8192 - stderrBytes));
    stderrBytes += part.length;
    appendFileSync(daemonLog, part);
    stderr = (stderr + bytes).slice(-8192);
  });
  daemon.once("exit", (code, signal) =>
    appendFileSync(
      traceFile,
      `${JSON.stringify({ at: Date.now(), kind: "daemon-exit", pid: daemon.pid, code, signal })}\n`,
    ),
  );
  const closeDaemon = async () => {
    if (daemon.exitCode === null && daemon.signalCode === null) {
      const closed = once(daemon, "close");
      daemon.kill("SIGTERM");
      await closed;
    }
  };
  cleanup.apps.push(closeDaemon);
  const socket = path.join(remoteHome, ".foom-host/host-v2.sock");
  await expect
    .poll(async () => {
      try {
        return (await stat(socket)).isSocket();
      } catch {
        return false;
      }
    })
    .toBe(true);
  phase("daemon startup");
  assert.equal((await stat(socket)).mode & 0o777, 0o600);
  assert.equal((await stat(path.dirname(socket))).mode & 0o777, 0o700);
  assert.equal(stderr, "");
  return {
    sshLog,
    root,
    cleanup,
    remoteHome,
    bin,
    manifest,
    pidFile,
    shell,
    colorRecord,
    colorProbe,
    daemon,
    closeDaemon,
    socket,
    phase,
    traceFile,
    sshOwners: async (id) => [
      ...new Set(
        (await readFile(traceFile, "utf8"))
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .filter(
            (row) =>
              row.kind === "response" &&
              row.type === "open-result" &&
              row.state === "live" &&
              row.id === id,
          )
          .map((row) => row.pid),
      ),
    ],
  };
}

async function remoteApp(context, fixture) {
  const { bin, cleanup, manifest } = fixture;
  const app = await launchApp(context, {
    fixture: "empty-board",
    env: { PATH: bin, SSH_AUTH_SOCK: "" },
    args: ["--remote-shell-spike=fixture-cloud"],
  });
  // Teardown always closes the hub before the explicitly owned fixture daemon.
  cleanup.apps.push(cleanup.apps.shift());
  assert.equal(await app.evaluate(({ app }) => app.getVersion()), manifest.version);
  const page = await boardPage(app);
  const profilePath = await app.evaluate(({ app }) => app.getPath("userData"));
  const profileTag = JSON.parse(
    await readFile(path.join(profilePath, "settings.json"), "utf8"),
  ).remoteProfile;
  assert.match(profileTag, /^[a-f0-9]{32}$/u);
  fixture.phase("hub launch");
  const hubHome = await app.evaluate(({ app }) => app.getPath("home"));
  return { app, page, profilePath, profileTag, hubHome };
}

async function remoteShell(page, phase) {
  await page.evaluate(() => {
    window.remoteReplayTokens = new Set();
    window.remoteReplayId = undefined;
    window.stopRemoteReplay = window.desktop.onData((id, token) => {
      if (window.remoteReplayId === undefined || window.remoteReplayId === id)
        window.remoteReplayTokens.add(token);
    });
  });
  await evaluateSettings(page, () => window.desktop.saveSetup({ terminalTheme: "foom-dark" }));
  // Await the launch capability's completion before asserting its UI. Bootstrap
  // transfers a full runtime and is an asynchronous operation, unlike a local PTY.
  await page.evaluate(() => window.desktop.sidebarCommand({ kind: "home-shell" }));
  await page.locator(".board-row[data-kind='shell']").click();
  await expect(page.locator(".terminal-tile[data-kind='shell']")).toHaveCount(1);
  let id;
  await expect
    .poll(async () => {
      id = (await page.evaluate(() => window.desktop.workspace())).terminals[0]?.id;
      return Boolean(id);
    })
    .toBe(true);
  await page.evaluate((id) => {
    window.remoteReplayId = id;
  }, id);
  const tail = () =>
    page.evaluate(async (id) => (await window.desktop.tail(id, 40)).join("\n"), id);
  await expect.poll(tail).toMatch(/[$#>]\s*$/);
  phase("upload and shell bootstrap");
  return { id, tail };
}

async function preparePersistentShell(page, fixture, tail) {
  const { remoteHome, colorProbe } = fixture;
  // A shell variable and PID prove process continuity, not merely replayed text.
  await page.keyboard.type(
    'persist=STILL_ALIVE; printf \'REMOTE_READY:%s:%s\\n\' "$persist" "$$"; pwd',
  );
  await page.keyboard.press("Enter");
  await expect.poll(tail).toContain("REMOTE_READY:STILL_ALIVE:");
  const pid = (await tail()).match(/REMOTE_READY:STILL_ALIVE:(\d+)/)?.[1];
  assert.ok(pid);
  const colorRecord = `${fixture.colorRecord}.${pid}`;
  const darkColors = JSON.parse(await readFile(colorRecord, "utf8"));
  assert.ok(darkColors.includes(oscColor(10, "#f4efff")));
  assert.ok(darkColors.includes(oscColor(11, "#05040a")));
  await expect.poll(async () => (await tail()).replaceAll("\n", "")).toContain(remoteHome);
  await page.keyboard.type(
    "printf 'INITIAL_MASK:'; umask; : > terminal-file; mkdir terminal-dir; umask 027; printf 'MASK_FILES_READY\\n'",
  );
  await page.keyboard.press("Enter");
  await expect.poll(tail).toMatch(/INITIAL_MASK:0*2(?:\n|\r|$)/);
  await expect.poll(tail).toMatch(/(?:^|\n)MASK_FILES_READY(?:\n|$)/);
  assert.equal((await stat(path.join(remoteHome, "terminal-file"))).mode & 0o777, 0o664);
  assert.equal((await stat(path.join(remoteHome, "terminal-dir"))).mode & 0o777, 0o775);
  // Application-set background must survive transport and hub reattachment.
  await page.keyboard.type("printf '\\033]11;#123456\\007'");
  await page.keyboard.press("Enter");
  await page.keyboard.type(`'${colorProbe}'`);
  await page.keyboard.press("Enter");
  await expect
    .poll(async () => JSON.parse(await readFile(colorRecord, "utf8")))
    .toContain(oscColor(11, "#123456"));
  fixture.phase("persistent shell preparation");
  return pid;
}

async function hostShellPid(peer, marker = "FIXTURE_PID") {
  await peer.ask({ type: "write", data: `printf '${marker}:%s\\n' "$$"\r` });
  let pid;
  await expect
    .poll(async () => {
      const text = (await peer.ask({ type: "tail", lines: 40 })).lines.join("\n");
      pid = text.match(new RegExp(`(?:^|\\n)${marker}:(\\d+)(?:\\n|$)`))?.[1];
      return Boolean(pid);
    })
    .toBe(true);
  assert.ok(pid);
  return pid;
}

async function hostChannel(
  socket,
  build,
  id,
  cleanup,
  cols = 80,
  rows = 24,
  reattach = false,
  profile = "f".repeat(32),
  palette = {},
) {
  const { RemoteFrames, RemoteMessages, remoteFrame, remoteResponse } =
    require("../../build/shared/remote-host-protocol.js");
  const channel = createConnection(socket);
  cleanup.apps.unshift(async () => {
    channel.destroy();
  });
  const pending = new Map();
  const events = new EventEmitter();
  const reader = new RemoteFrames();
  const messages = new RemoteMessages();
  const failed = () => {
    for (const request of pending.values())
      request.reject(new Error("Remote fixture channel closed"));
    pending.clear();
  };
  channel.on("error", failed);
  channel.once("close", failed);
  channel.on("data", (bytes) =>
    reader.push(bytes, (wire) => {
      assert.ok(remoteResponse(wire));
      const message = messages.push(wire);
      if (!message) return;
      if (message.type === "data") events.emit("data", message);
      const key = message.type === "hello" ? 0 : message.request;
      const request = pending.get(key);
      if (request) {
        pending.delete(key);
        if (message.type === "error") request.reject(new Error("Remote fixture request failed"));
        else request.resolve(message);
      }
    }),
  );
  await once(channel, "connect");
  const greeted = new Promise((resolve, reject) => pending.set(0, { resolve, reject }));
  channel.write(remoteFrame({ type: "hello", build }));
  assert.equal((await greeted).build, build);
  let request = 100;
  const ask = (message) =>
    new Promise((resolve, reject) => {
      const number = ++request;
      pending.set(number, { resolve, reject });
      channel.write(remoteFrame({ ...message, id, request: number }));
    });
  const opened = await ask({
    type: "open",
    cols,
    rows,
    reattach,
    ...palette,
    ...(profile ? { profile } : {}),
  });
  if (!reattach && opened.state === "live")
    await expect
      .poll(async () => (await ask({ type: "tail", lines: 4 })).lines.join("\n"))
      .toMatch(/[$#>]\s*$/);
  return { ask, events, opened, close: () => channel.destroy() };
}

async function wideReplay(root, socket, build, cleanup) {
  const { Terminal } = require("@xterm/headless");
  const { SerializeAddon } = require("@xterm/addon-serialize");
  const { MAX_REMOTE_MESSAGE } = require("../../build/shared/remote-host-protocol.js");
  const options = { cols: 400, rows: 24, scrollback: 10000, allowProposedApi: true };
  const reference = new Terminal(options);
  const view = new Terminal(options);
  const addon = new SerializeAddon();
  reference.loadAddon(addon);
  const line = "\x1b[31mA\x1b[32mB".repeat(200) + "\r\n";
  const write = (terminal, data) =>
    new Promise((resolve) => {
      terminal.write(data, resolve);
    });
  const visible = (terminal) =>
    Array.from({ length: 24 }, (_, y) =>
      terminal.buffer.active.getLine(terminal.buffer.active.baseY + y)?.translateToString(true),
    );
  let peer;
  try {
    // This native-host integration case uses real serialization without V8 unit
    // coverage instrumentation; neither fixture generation nor replay is mocked.
    await write(reference, line.repeat(10000));
    assert.ok(JSON.stringify(addon.serialize()).length > MAX_REMOTE_MESSAGE);
    const generator = path.join(root, "wide-output.cjs");
    const pidFile = path.join(root, "wide-shell-pid");
    await writeFile(
      generator,
      `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.ppid));\n` +
        `process.stdout.write(${JSON.stringify("\x1bc")} + ${JSON.stringify(line)}.repeat(10000) + ${JSON.stringify("\x1b]0;WIDE_READY\x07")});\n`,
    );
    peer = await hostChannel(socket, build, "wide", cleanup, 400, 24);
    const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
    const command = [process.execPath, generator].map(quote).join(" ");
    await peer.ask({ type: "write", data: `PS1=''; widePersist=WIDE_ALIVE; ${command}\r` });
    let expected;
    await expect
      .poll(async () => {
        expected = await peer.ask({ type: "screen" });
        return expected.title;
      })
      .toBe("WIDE_READY");
    assert.deepEqual(expected.lines, visible(reference));
    const pid = (await readFile(pidFile, "utf8")).trim();
    peer.close();
    peer = await hostChannel(socket, build, "wide", cleanup, 400, 24, true);
    const replayed = once(peer.events, "data");
    const [[replay]] = await Promise.all([
      replayed,
      peer.ask({ type: "attach", view: "wide-view" }),
    ]);
    assert.ok(JSON.stringify(replay).length <= MAX_REMOTE_MESSAGE);
    await write(view, replay.data);
    assert.deepEqual(visible(view), expected.lines);
    assert.equal(view.buffer.normal.baseY, 0);
    assert.equal(view.buffer.active.cursorX, reference.buffer.active.cursorX);
    assert.equal(view.buffer.active.cursorY, reference.buffer.active.cursorY);
    const colors = (terminal) =>
      Array.from({ length: 23 }, (_, y) => {
        const row = terminal.buffer.active.getLine(terminal.buffer.active.baseY + y);
        return Array.from({ length: 400 }, (_, x) => row.getCell(x).getFgColor());
      });
    assert.deepEqual(colors(view), colors(reference));
    await peer.ask({ type: "acknowledge", token: replay.token, count: replay.data.length });
    const retained = await peer.ask({ type: "tail", lines: 10000 });
    assert.equal(retained.lines.length, 10000);
    assert.ok(retained.lines.every((row) => row === "AB".repeat(200)));
    await peer.ask({ type: "write", data: 'printf \'WIDE_AFTER:%s:%s\\n\' "$widePersist" "$$"\r' });
    await expect
      .poll(async () => (await peer.ask({ type: "tail", lines: 4 })).lines.join("\n"))
      .toContain(`WIDE_AFTER:WIDE_ALIVE:${pid}`);
  } finally {
    peer?.close();
    reference.dispose();
    view.dispose();
  }
}
