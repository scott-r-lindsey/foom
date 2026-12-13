const assert = require("node:assert/strict");
const { publishFixtureRecord } = require("./fixture-records.js");
const { execFile } = require("node:child_process");
const { chmod, copyFile, mkdir, readFile, rename, writeFile } = require("node:fs/promises");
const path = require("node:path");
const { promisify } = require("node:util");
const { expect } = require("./test-policy.js");
const run = promisify(execFile);

// A native SEA fixture for the bundled Codex adapter. No config-provider installation
// or native home override; packaged Electron resolves home independently of HOME.
async function installManualAgent(home, bin, configSession = false, signal) {
  const temporary = path.join(home, "manual-sea");
  await mkdir(temporary);
  const name = process.platform === "win32" ? "codex.exe" : "codex";
  // Keep discovery from seeing the Node copy until its fixture and signature are ready.
  const executable = path.join(temporary, name);
  await copyFile(process.execPath, executable);
  await chmod(executable, 0o755);
  const report = path.join(home, "manual-report.json");
  const script = path.join(home, "manual-agent.cjs");
  const toolsToRefuse = require("../../build/shared/control-tools.js")
    .mcpTools(4, ["codex"])
    .map((tool) => tool.name)
    .filter((name) => name !== "manual");
  await writeFile(
    script,
    `
const publish = ${publishFixtureRecord.toString()};
if (process.argv.includes('--version')) { console.log('codex-cli 0.161.0'); process.exit(0); }
if (process.argv.includes('--help')) { console.log('-c --no-alt-screen'); process.exit(0); }
(async () => {
  const args = process.argv.slice(2);
  const server = args.find(arg => arg.startsWith('mcp_servers.') && arg.includes('={url='));
  if (!server) throw Error('Missing MCP attachment');
  const name = server.slice(0, server.indexOf('='));
  if (!args.includes(name + '.default_tools_approval_mode="approve"')) throw Error('Missing scoped MCP approval');
  const url = process.env.FOOM_CONTROL_URL.replace('/control/v1', '/mcp');
  let session;
  const request = async (message) => {
    const response = await fetch(url, { method: 'POST', headers: {
      Authorization: 'Bearer ' + process.env.FOOM_CONTROL_TOKEN,
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      ...(session ? { 'Mcp-Session-Id': session, 'Mcp-Protocol-Version': '2025-11-25' } : {})
    }, body: JSON.stringify({ jsonrpc: '2.0', ...Object.fromEntries(Object.entries(message).filter(([key]) => key !== 'expectError')) }) });
    if (!response.ok) throw Error('HTTP ' + response.status);
    session ||= response.headers.get('mcp-session-id');
    if (response.status === 202) return;
    const body = await response.json();
    if (message.expectError) return body;
    if (body.result?.isError || body.error) throw Error(JSON.stringify(body));
    return body.result;
  };
  const initialized = await request({ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'manual-fixture', version: '1' } } });
  await request({ method: 'notifications/initialized' });
  const tools = await request({ id: 2, method: 'tools/list' });
  const list = await request({ id: 3, method: 'tools/call', params: { name: 'manual' } });
  const section = ${JSON.stringify(configSession ? "registered-hosts" : "shortcuts")};
  let text = '', page = 0;
  for (;;) {
    const result = await request({ id: 4 + page, method: 'tools/call', params: { name: 'manual', arguments: { section, page } } });
    text += result.structuredContent.text;
    if (result.structuredContent.nextPage === undefined) break;
    page = result.structuredContent.nextPage;
  }
  const refused = [];
  let suggestion;
  if (${configSession}) {
    const propose = (args) => request({id:501,method:'tools/call',params:{name:'suggest_host',arguments:args},expectError:true});
    const bad = await propose({host:"worker",action:"add"});
    if (bad.result?.structuredContent?.code !== "invalid_request") throw Error("Invalid proposal accepted");
    const submitted = await propose({host:"user@worker",codeFolder:"~/work"});
    if (submitted.result?.structuredContent?.code !== "pending") throw Error("Suggestion missing");
    do {
      suggestion = await request({id:502,method:'tools/call',params:{name:'host_suggestion_result',arguments:{}}});
      if(suggestion.structuredContent.code === "pending") await new Promise(resolve=>setTimeout(resolve,100));
    } while (suggestion.structuredContent.code === "pending");
  }
  if (${configSession}) {
    for (const name of ${JSON.stringify(toolsToRefuse)}) {
      const result = await request({ id: 500, method: 'tools/call', params: { name }, expectError: true });
      if (result.jsonrpc !== '2.0' || result.id !== 500 || result.error?.code !== -32602 || result.error.message !== 'Unknown tool' || result.result !== undefined) throw Error('Unexpected tool envelope: ' + name);
      refused.push(name);
    }
  }
  publish(${JSON.stringify(report)}, JSON.stringify({ url, token: process.env.FOOM_CONTROL_TOKEN, session, refused, suggestion, instructions: initialized.instructions, tools: tools.tools.map(t => t.name), sections: list.structuredContent.sections, text }));
})().catch(error => publish(${JSON.stringify(report)}, JSON.stringify({ error: String(error) })));
`,
  );
  const blob = path.join(temporary, "agent.blob");
  const config = path.join(temporary, "sea.json");
  await writeFile(
    config,
    JSON.stringify({
      main: script,
      output: blob,
      disableExperimentalSEAWarning: true,
      useSnapshot: false,
      useCodeCache: false,
      execArgvExtension: "none",
    }),
  );
  await run(process.execPath, ["--experimental-sea-config", config], { signal });
  if (process.platform === "darwin")
    await run("codesign", ["--remove-signature", executable], { signal });
  await run(
    process.execPath,
    [
      path.join(__dirname, "../../node_modules/postject/dist/cli.js"),
      executable,
      "NODE_SEA_BLOB",
      blob,
      "--sentinel-fuse",
      "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
      ...(process.platform === "darwin" ? ["--macho-segment-name", "NODE_SEA"] : []),
    ],
    { signal },
  );
  if (process.platform === "darwin") await run("codesign", ["--sign", "-", executable], { signal });
  signal?.throwIfAborted();
  await rename(executable, path.join(bin, name));
  return report;
}

async function assertManualAgent(page, repository, report, index) {
  await expect
    .poll(async () => {
      const scan = await page.evaluate(() => window.desktop.scanAgents(true));
      return scan.agents.some((agent) => agent.id === "codex" && agent.path !== null);
    })
    .toBe(true);
  await page.evaluate(
    (repository) =>
      window.desktop.sidebarCommand({
        kind: "launch",
        repository,
        worktree: repository,
        run: "codex",
      }),
    repository,
  );
  let result;
  await expect
    .poll(async () => {
      try {
        result = JSON.parse(await readFile(report, "utf8"));
        return true;
      } catch {
        return false;
      }
    })
    .toBe(true);
  assert.equal(result.error, undefined);
  assert.ok(result.instructions.includes("For questions about using Foom, call manual."));
  assert.ok(result.tools.includes("manual"));
  assert.deepEqual(
    result.sections.map((section) => section.id),
    index.map((section) => section.id),
  );
  assert.equal(
    result.text,
    index.find((section) => section.id === "shortcuts").paragraphs.join("\n\n"),
  );
  assert.match(result.text, /New Window/);
  let terminal;
  await expect
    .poll(async () => {
      terminal = (await page.evaluate(() => window.desktop.workspace())).terminals.find(
        (entry) => entry.agent === "codex",
      );
      return terminal?.exitCode;
    })
    .toBe(0);
  await page.evaluate((id) => window.desktop.sidebarCommand({ kind: "close", id }), terminal.id);
}
module.exports = { installManualAgent, assertManualAgent };
