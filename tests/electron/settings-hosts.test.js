const { waitForHostsSnapshot } = require("./view-fixture.js");
const { test } = require("./test-shard.js");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { gzipSync } = require("node:zlib");
const {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  writeFile,
  rename,
  rm,
} = require("node:fs/promises");
const path = require("node:path");
const { tmpdir } = require("node:os");
const { gitSync } = require("../helpers/git.js");
const { evidencePath } = require("../helpers/evidence.js");
const { deadline, expect } = require("./test-policy.js");
const {
  boardPage,
  confirmationPage,
  fixtureCleanup,
  launchApp,
  quitAndWait,
  openSettingsScreen,
  waitForSettingsScreen,
  closeSettingsScreen,
  evaluateSettings,
  removeAfterApps,
  assertAccessible,
} = require("./harness.js");

async function selectTheme(page, mode) {
  await page.evaluate(
    (mode) => window.desktop.saveSetup({ interfaceTheme: `eclipse-${mode}` }),
    mode,
  );
  await expect
    .poll(() => page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches))
    .toBe(mode === "dark");
}

async function captureHosts(
  app,
  page,
  name,
  area = page.locator(".hosts-page:visible, .repository-hosts:visible").first(),
) {
  if (!(await area.count())) return;
  const original = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  const height = await area.evaluate(
    (element) => Math.ceil(element.getBoundingClientRect().height) + 160,
  );
  // Xvfb permits tall review crops; macOS constrains native windows to its display.
  const resizeForCapture = process.platform === "linux" && height > original.height;
  const resize = async (size) => {
    await app.evaluate(
      ({ BrowserWindow }, { size, url }) => {
        BrowserWindow.getAllWindows()
          .find((window) => window.webContents.getURL() === url)
          .setContentSize(size.width, size.height);
      },
      { size, url: page.url() },
    );
    await expect
      .poll(() => page.evaluate(() => ({ width: innerWidth, height: innerHeight })))
      .toEqual(size);
  };
  try {
    if (resizeForCapture) await resize({ ...original, height });
    for (const mode of ["light", "dark"]) {
      await selectTheme(page, mode);
      await area.screenshot({
        path: evidencePath(
          `${/^(?:1036|1059|1061|1062|1067|1074|1131|1259|1260|1261|1262|1263|1264|1378)\//u.test(name) ? name : `1074/${name}`}-${mode}.png`,
        ),
      });
    }
  } finally {
    if (resizeForCapture) await resize(original);
  }
}

async function assertHostColumns(card) {
  const starts = await card
    .locator(".host-check-row:visible > .host-status > span:last-child")
    .evaluateAll((statuses) => statuses.map((status) => status.getBoundingClientRect().left));
  assert.ok(starts.length >= 4, "Host checks include the code folder row");
  assert.ok(Math.max(...starts) - Math.min(...starts) < 1, JSON.stringify(starts));
}

async function settleFixtureSidebar(app) {
  await app.evaluate(async ({ app }) => {
    const load = process
      .getBuiltinModule("node:module")
      .createRequire(app.getAppPath() + "/package.json");
    await load("./build/main/workspace/workspace.js").settleFixtureSidebar();
  });
}

async function hostsFixture(
  context,
  captureEnrollment = false,
  initialScenario = {},
  {
    trackSidebar = false,
    failFirstChecklistSave = false,
    setupAgent = false,
    suggestHost = false,
  } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), "hosts-settings-"));
  removeAfterApps(context, root);
  const bin = path.join(root, "bin");
  await mkdir(bin);
  const calls = path.join(root, "calls.jsonl");
  await writeFile(calls, "");
  const recipeCalls = path.join(root, "recipes.jsonl");
  const scenario = path.join(root, "scenario.json");
  await writeFile(scenario, JSON.stringify(initialScenario));
  const setupArguments = path.join(root, "setup-arguments.json");
  if (setupAgent) {
    for (const [agent, version, help] of [
      ["claude", "2.1.285 (Claude Code)", "--settings"],
      ["codex", "codex-cli 0.155.1", "-c --no-alt-screen"],
    ]) {
      await writeFile(
        path.join(bin, agent),
        `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) process.stdout.write(${JSON.stringify(version + "\n")});
else if (args.includes('--help')) process.stdout.write(${JSON.stringify(help + "\n")});
else {
  fs.writeFileSync(${JSON.stringify(setupArguments)}, JSON.stringify({ agent: ${JSON.stringify(agent)}, args }));
  process.stdout.write('LOCAL_SETUP_AGENT_READY\\r\\n');
  let asked = false;
  const timer = setInterval(() => {
    const scenario = JSON.parse(fs.readFileSync(${JSON.stringify(scenario)}, 'utf8'));
    if (scenario.askSetup && !asked) {
      asked = true;
      process.stdout.write('\\x1b]2;Action Required | codex\\x07Approval requested\\r\\n');
    }
    if (scenario.finishSetup) clearInterval(timer);
  }, 20);
}
`,
        { mode: 0o700 },
      );
    }
  }
  const overflowInfo = path.join(root, "diagnostic-overflow.json");
  const knownHosts = path.join(root, "known_hosts");
  await writeFile(knownHosts, "");
  const cloneReason = path.join(root, "clone-reason");
  await writeFile(cloneReason, "origin-auth");
  await writeFile(recipeCalls, "");
  const recipeFixture = path.join(root, "recipe-fixture.js");
  await writeFile(
    recipeFixture,
    `const fs=require('node:fs');fs.appendFileSync(${JSON.stringify(recipeCalls)},JSON.stringify(process.argv.slice(2))+'\\n');process.stdout.write('FIXTURE_RECIPE_COMPLETE\\r\\n');`,
  );
  const bytes = Buffer.from("fixture daemon artifact, never executed");
  const compressed = gzipSync(bytes);
  const sha256 = (data) => createHash("sha256").update(data).digest("hex");
  const platform = process.platform;
  const catalog = path.resolve("build/remote-hosts", `${platform}-${process.arch}`);
  const backups = new Map();
  for (const name of ["foom-host.gz", "manifest.json"]) {
    try {
      backups.set(name, await readFile(path.join(catalog, name)));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  await mkdir(catalog, { recursive: true });
  const manifest = {
    version: require("../../package.json").version,
    protocol: 3,
    source: gitSync(["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    platform,
    arch: process.arch,
    size: bytes.length,
    sha256: sha256(bytes),
    gzipSize: compressed.length,
    gzipSha256: sha256(compressed),
  };
  await writeFile(path.join(catalog, "foom-host.gz"), compressed);
  await writeFile(path.join(catalog, "manifest.json"), JSON.stringify(manifest));
  // Fixture SSH verifies argv hardening, emulates only bootstrap + closed protocol
  // operations, and never invokes SSH, a shell, Git, an agent or the network.
  await writeFile(
    path.join(bin, "ssh"),
    `#!${process.execPath}
const assert = require('node:assert/strict');
const { appendFileSync, renameSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const clientError = (text) => { const index = args.indexOf('-E'); if (index >= 0) appendFileSync(args[index + 1], text); else process.stderr.write(text); };
const current = JSON.parse(require('node:fs').readFileSync(${JSON.stringify(scenario)},'utf8'));
if (args[0] === '-V') { process.stderr.write(current.oldSsh ? 'OpenSSH_8.3p1, fixture' : 'OpenSSH_9.9p1, fixture'); process.exit(0); }
if (args[0] === '-G') { process.stdout.write('hostname fixture-cloud\\nport 22\\n'); process.exit(0); }
if (args.includes('BatchMode=no')) {
 for(const option of ['StrictHostKeyChecking=ask','PasswordAuthentication=no','KbdInteractiveAuthentication=no','ClearAllForwardings=yes','ForwardAgent=no','ForwardX11=no']) assert.ok(args.includes(option));
 assert.equal(args.at(-1),'true'); assert.equal(process.env.SSH_ASKPASS_REQUIRE,'force');
 assert.equal(process.env.DISPLAY, undefined); assert.equal(process.env.TERM, undefined);
 const prompt="The authenticity of host 'fixture-cloud (192.0.2.1)' can't be established.\\nED25519 key fingerprint is SHA256:"+'a'.repeat(43)+".\\nThis key is not known by any other names.\\nAre you sure you want to continue connecting (yes/no/[fingerprint])? ";
 const helper=require('node:child_process').spawnSync(process.env.SSH_ASKPASS,[current.badPrompt || prompt],{env:process.env,encoding:'utf8'});
 if(helper.status===0 && helper.stdout==='yes\\n') require('node:fs').writeFileSync(${JSON.stringify(knownHosts)},'fixture-cloud fixture-key\\n');
 process.exit(255);
}
// An active fixture master bypasses a changed key unless the probe disables multiplexing.
const reusingMaster = current.controlMasterActive && !args.includes('ControlPath=none');
if (current.sshFailure === 'changed' && !reusingMaster) {
 const changedKey = () => { clientError('@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\\nHost key verification failed.\\n'); process.exit(255); };
 if(current.holdChangedKey) {
  setInterval(() => { if(!JSON.parse(require('node:fs').readFileSync(${JSON.stringify(scenario)},'utf8')).holdChangedKey) changedKey(); },20);
  return;
 }
 changedKey();
}
if (current.sshFailure === 'unknown' && !require('node:fs').readFileSync(${JSON.stringify(knownHosts)},'utf8')) { clientError('No ED25519 host key is known for fixture-cloud and you have requested strict checking.\\nHost key verification failed.\\n'); process.exit(255); }
if (current.loginRejected) { clientError('user@fixture-cloud: Permission denied (publickey).\\n'); process.exit(255); }
for (const flag of ['BatchMode=yes','ClearAllForwardings=yes','ForwardAgent=no','ForwardX11=no','ConnectTimeout=10']) assert.ok(args.includes(flag));
const split = args.indexOf('--'); const host = args[split+1];
assert.ok(['fixture-cloud','other-cloud','offline-cloud','version-cloud','invalid-cloud','provider-cloud','configuration-cloud','cancelled-cloud'].includes(host));
appendFileSync(${JSON.stringify(calls)},JSON.stringify({host,message:{type:'ssh'},pid:process.pid})+'\\n');
if (host === 'offline-cloud') { process.stderr.write('RAW SSH SECRET'); process.exit(1); }
if ((args.at(-1) === 'uname -s; uname -m' || args.at(-1).includes('FOOM-PROBED')) && current.diagnosticOverflow) {
 const diagnostic = args[args.indexOf('-E') + 1];
 assert.ok(diagnostic);
 require('node:fs').appendFileSync(${JSON.stringify(overflowInfo)}, JSON.stringify({diagnostic, pid:process.pid})+'\\n');
 require('node:fs').appendFileSync(diagnostic, Buffer.alloc(16385));
 setInterval(() => {}, 1000);
 return;
}
if ((args.at(-1) === 'uname -s; uname -m' || args.at(-1).includes('FOOM-PROBED')) && current.remoteHostKeyExit) { process.stderr.write('No ED25519 host key is known for fixture-cloud and you have requested strict checking.\\nHost key verification failed.\\n'); process.exit(current.remoteHostKeyExit); }
if (args.at(-1) === 'uname -s; uname -m') {
 const sendPlatform = () => { process.stdout.write(${JSON.stringify(`${platform === "darwin" ? "Darwin" : "Linux"}\n${process.arch === "x64" ? "x86_64" : platform === "darwin" ? "arm64" : "aarch64"}\n`)}); process.exit(0); };
 if (current.holdSetupSsh && args.includes('ControlPath=none')) {
  appendFileSync(${JSON.stringify(calls)},JSON.stringify({host,phase:'setup-ssh-held'})+'\\n');
  setInterval(() => { if(!JSON.parse(require('node:fs').readFileSync(${JSON.stringify(scenario)},'utf8')).holdSetupSsh) sendPlatform(); },20);
  return;
 }
 sendPlatform();
}
// Standalone fixed libc preflight has no daemon protocol handshake.
if (args.at(-1).includes('FOOM-LIBC-UNSUPPORTED') && !args.at(-1).includes('FOOM-READY') && !args.at(-1).includes('FOOM-PROBED')) {
 if (current.libcKeyChanged) { clientError('@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\\nHost key verification failed.\\n'); process.exit(255); }
 if(require('node:fs').readFileSync(${JSON.stringify(scenario)},'utf8').includes('musl')) { process.stdout.write('FOOM-LIBC-UNSUPPORTED'); process.exit(1); }
 process.exit(0);
}
if (current.failBootstrap) {
 appendFileSync(${JSON.stringify(calls)},JSON.stringify({host,phase:'bootstrap'})+'\\n');
 if (!current.holdBootstrap) process.exit(1);
 setInterval(() => { if(!JSON.parse(require('node:fs').readFileSync(${JSON.stringify(scenario)},'utf8')).holdBootstrap) process.exit(1); },20);
 return;
}
const checking=args.at(-1).includes('FOOM-PROBED');
if(checking) for(const option of ['ControlMaster=no','ControlPath=none','ControlPersist=no']) assert.ok(args.includes(option));
if(checking) process.stdout.write(${JSON.stringify(`${platform === "darwin" ? "Darwin" : "Linux"}\n${process.arch === "x64" ? "x86_64" : platform === "darwin" ? "arm64" : "aarch64"}\n`)}+(JSON.stringify(current).includes('musl')?'FOOM-LIBC-UNSUPPORTED':'FOOM-LIBC-OK')+'\\nFOOM-PROBED\\n');
else process.stdout.write('FOOM-READY\\n');
let bootstrapPending=checking;
let input=Buffer.alloc(0), terminalOutput='', recipeInput='', recipeEnded=false, trustingOrigin=false, finishTimer;
const {spawnSync}=require('node:child_process');
const {selectHostRecipe,recipeDigestInput}=require(${JSON.stringify(path.resolve("build/shared/registered-host-recipes.js"))});
function frame(message) { const data=Buffer.from(JSON.stringify({version:3,message})); const head=Buffer.alloc(4); head.writeUInt32BE(data.length); return Buffer.concat([head,data]); }
function send(message) { process.stdout.write(frame(message)); }
function sendReady() {process.stdout.write('FOOM-READY\\n');}
process.stdin.on('data', bytes => {
 input=Buffer.concat([input,bytes]);
 if(bootstrapPending) {const end=input.indexOf(10);if(end<0)return; const size=Number(input.subarray(0,end).toString());if(input.length<end+1+size)return;input=input.subarray(end+1+size);bootstrapPending=false;sendReady();}
 while(input.length>=4 && input.length>=4+input.readUInt32BE(0)) {
  const n=input.readUInt32BE(0); const {message}=JSON.parse(input.subarray(4,4+n)); input=input.subarray(4+n);
  if(message.type==='open') {
    assert.equal(message.human,true);
    if(message.trustOrigin) {
      const {originSshArgs}=require(${JSON.stringify(path.resolve("build/shared/registered-hosts.js"))});
      assert.equal(message.trustOrigin,'git@forge.test:team/project.git');
      const args=originSshArgs(message.trustOrigin);
      assert.ok(args.includes('StrictHostKeyChecking=ask'));
      assert.deepEqual(args.slice(-2),['--','git@forge.test']);
      trustingOrigin=true;
      terminalOutput='ED25519 key fingerprint is SHA256:fixture-fingerprint.\\r\\nAre you sure you want to continue connecting (yes/no/[fingerprint])? ';
      send({type:'open-result',id:message.id,request:message.request,state:'live'});continue;
    }
    const setup=message.recipe.tool==='codex'?require(${JSON.stringify(path.resolve("build/shared/bundled-agents/codex.json"))}).hostSetup:undefined;
    const recipe=selectHostRecipe(message.recipe,{distro:'debian',libc:'supported',packageManager:'apt'},setup);
    assert.equal(message.recipe.digest,require('node:crypto').createHash('sha256').update(recipeDigestInput(recipe)).digest('hex'));
    assert.ok(recipe);
    for (const step of recipe.steps) {
      const child=spawnSync(${JSON.stringify(process.execPath)},[${JSON.stringify(recipeFixture)},...step],{env:{},encoding:'utf8'});
      assert.equal(child.status,0); terminalOutput=child.stdout;
      if(step[1]==='--vendor-script') terminalOutput='\\x1bcDownload https://chatgpt.com/codex/install.sh\\r\\nCODEX_NON_INTERACTIVE=1 /bin/sh /fixture/install.sh\\r\\nFixture installer\\r\\n';
      if(message.recipe.action==='install-plugin') terminalOutput='foom-host --stage-plugin agy\\r\\nagy plugin install /fixture/staged-plugin\\r\\n';
    }
    const immediate=JSON.parse(require('node:fs').readFileSync(${JSON.stringify(scenario)},'utf8'));
    if(immediate.githubDevice) terminalOutput='! First copy your one-time code: ABCD-1234\\r\\nOpen this URL to continue in your web browser: https://evil.test/\\r\\n';
    const opened={type:'open-result',id:message.id,request:message.request,state:'live'};
    if(immediate.recipeImmediateExit) {
      recipeEnded=true;
      require('node:fs').writeFileSync(${JSON.stringify(scenario)},JSON.stringify({...immediate,facts:{...immediate.facts,tools:[{id:'git',state:'ready',signIn:'unknown'},{id:'gh',state:'ready',signIn:'signed-out'}]}}));
      process.stdout.write(Buffer.concat([frame(opened),frame({type:'exit',id:message.id,code:0})]));
    } else send(opened);
    if(message.recipe.tool==='gh' && message.recipe.action!=='install' && !recipeEnded) finishTimer=setInterval(()=>{ const next=JSON.parse(require('node:fs').readFileSync(${JSON.stringify(scenario)},'utf8')); if(next.recipeExit !== undefined && !next.recipeInteractive && !recipeEnded) { recipeEnded=true;clearInterval(finishTimer);send({type:'exit',id:message.id,code:next.recipeExit}); } },20);
    continue;
  }
  if('id' in message) {
    if(message.type==='stop') {
      const signaled=!recipeEnded;recipeEnded=true;clearInterval(finishTimer);
      if(signaled) send({type:'exit',id:message.id,code:143});
      send({type:'result',id:message.id,request:message.request,lines:[],signaled});continue;
    }
    if(message.type==='kill') {
      appendFileSync(${JSON.stringify(calls)},JSON.stringify({host,message:{type:message.type,id:message.id},closed:message.id})+'\\n');
      recipeEnded=true;clearInterval(finishTimer);
      send({type:'exit',id:message.id,code:143});
    }
    const recipeSettings=JSON.parse(require('node:fs').readFileSync(${JSON.stringify(scenario)},'utf8'));
    if(message.type==='write' && trustingOrigin && !recipeEnded) {
      recipeInput+=message.data;
      if(recipeInput.endsWith(String.fromCharCode(13))) {
        recipeEnded=true;
        assert.equal(recipeInput,'yes'+String.fromCharCode(13));
        appendFileSync(${JSON.stringify(calls)},JSON.stringify({host,message:{type:'origin-answer',answer:'yes'}})+'\\n');
        // The separate inspect fixture may be reading this file.
        const nextScenario=${JSON.stringify(scenario)}+'.origin-'+process.pid;
        writeFileSync(nextScenario,JSON.stringify({...recipeSettings,origin:undefined}));
        renameSync(nextScenario,${JSON.stringify(scenario)});
        send({type:'exit',id:message.id,code:1});
      }
    }
    if(message.type==='write' && recipeSettings.recipeInteractive && !recipeEnded) {
      recipeInput+=message.data;
      if(recipeInput.includes('fixture-password'+String.fromCharCode(13))) {
        recipeEnded=true;
        require('node:fs').writeFileSync(${JSON.stringify(scenario)},JSON.stringify({...recipeSettings,facts:{...recipeSettings.facts,tools:[{id:'git',state:'ready',signIn:'unknown'},{id:'gh',state:'ready',signIn:'signed-out'}]}}));
        send({type:'exit',id:message.id,code:recipeSettings.recipeExit ?? 0});
      }
    }
    if(message.type==='attach') {
      if(!finishTimer) finishTimer=setInterval(()=>{ const next=JSON.parse(require('node:fs').readFileSync(${JSON.stringify(scenario)},'utf8')); if(next.recipeExit !== undefined && !next.recipeInteractive && !recipeEnded) { recipeEnded=true;clearInterval(finishTimer);send({type:'exit',id:message.id,code:next.recipeExit}); } },20);
      const output = () => send({
          type: 'data',
          id: message.id,
          view: message.view,
          token: 'fixture-recipe',
          data: terminalOutput + (recipeSettings.recipeInteractive ? '[sudo] password: ' : ''),
      });
      if (trustingOrigin && recipeSettings.deferOriginPrompt) {
        const promptTimer = setInterval(() => {
          const next = JSON.parse(require('node:fs').readFileSync(${JSON.stringify(scenario)}, 'utf8'));
          if (recipeEnded || !next.deferOriginPrompt) {
            clearInterval(promptTimer);
            if (!recipeEnded) output();
          }
        }, 20);
        promptTimer.unref();
      } else output();
      if(recipeSettings.recipeExit !== undefined && !recipeSettings.recipeInteractive && !recipeEnded) {recipeEnded=true;send({type:'exit',id:message.id,code:recipeSettings.recipeExit});}
    }
    send({type:'result',id:message.id,request:message.request,lines:terminalOutput.split('\\r\\n'),cols:80,rows:24,title:'Recipe'});
    continue;
  }
  assert.equal('id' in message,false); appendFileSync(${JSON.stringify(calls)},JSON.stringify({host,message})+'\\n');
  if(message.type==='hello' && current.transportFailure) { if(current.transportFailure==='protocol') process.stdout.write(Buffer.from([0,0,0,1,255])); else process.exit(1); continue; }
  if(message.type==='hello') { const settings=JSON.parse(require('node:fs').readFileSync(${JSON.stringify(scenario)},'utf8')); send({type:'hello',hostCheckConnection:settings.oldCheckConnection?undefined:1,agentSettings:1,agentInstallEcho:settings.oldInstaller?undefined:1,codexApprovalCheck:1,...(settings.compatibleBuild?{build:'b'.repeat(64),compatible:2,startupTheme:1,hostFacts:1,hostPreflight:1,hostRowCheck:1}:{build:host==='version-cloud'?'b'.repeat(64):${JSON.stringify(manifest.sha256)}})}); continue; }
  if(message.type==='inventory') {send({type:'inventory-result',own:[],foreign:[]}); continue;}
  assert.equal(message.type,'manage');
  const scenario=require('node:fs').readFileSync(${JSON.stringify(scenario)},'utf8'); const settings=JSON.parse(scenario);
  if(settings.lateClientFailure && checking && message.operation==='inspect') {appendFileSync(args[args.indexOf('-E')+1],'fixture client connection reset\\n');process.exit(255);}
  let result;
  if(message.codeFolder==='~/unsafe') result={ok:false,reason:'unsafe-folder'};
  else if(message.codeFolder==='~/refused') result={ok:false,reason:'folder-refused'};
  else if(message.operation==='clone' && host==='fixture-cloud' && !settings.cloneSuccess) {process.stderr.write('RAW GIT SECRET');result={ok:false,reason:require('node:fs').readFileSync(${JSON.stringify(cloneReason)},'utf8')};}
  else {
   const folder=message.codeFolder.startsWith('~/')?'/remote/account/'+message.codeFolder.slice(2):message.codeFolder;
   result={ok:true,facts:{folder:{state:'pass'},codeFolder:folder,version:${JSON.stringify(manifest.version)},sessions:2,cores:8,load:[0.42,0.31,0.25],memoryTotal:17179869184,memoryAvailable:11811160064,requirements:{distro:'debian',libc:'supported',packageManager:'apt'},tools:[{id:'git',state:'missing',signIn:'unknown'},{id:'gh',state:'ready',signIn:'signed-out'}],agents:[{id:'claude',state:'ready'},{id:'codex',state:'missing'},{id:'agy',state:'unable'}]}};
   if(message.operation==='repository' || message.operation==='clone') result.checkout={path:folder+'/'+message.directory,state:message.operation==='clone'?'clean':'absent'};
  }
  // Successful empty discovery must populate the same cache as a real daemon reply.
  if(result.ok && message.operation==='list-worktrees') result.inventory={own:[],other:0};
  if(result.ok) { if(settings.facts) Object.assign(result.facts,settings.facts); if(!message.codexApprovalCheck) result.facts.agents = result.facts.agents.map(({codexApprovals, ...agent})=>agent); if(message.operation==='origin' && settings.origin) result={ok:false,reason:settings.origin}; if(message.operation==='repository' && settings.checkout && result.ok) { result.checkout.state=settings.checkout; } }
  if(message.operation==='inspect' && message.target?.kind==='facts' && settings.factsFailure) result={ok:false,reason:settings.factsFailure};
  if(message.operation==='inspect' && !message.partial && settings.inventoryFailure) result={ok:false,reason:settings.inventoryFailure};
  if(message.operation==='inspect' && !message.target && settings.inspectFailure) result={ok:false,reason:settings.inspectFailure};
  if(host==='invalid-cloud') result={ok:true,facts:{}};
  const failures={'provider-cloud':'provider-invalid','configuration-cloud':'configuration-changed','cancelled-cloud':'cancelled'};
  if(failures[host]) result={ok:false,reason:failures[host]};
  const held = settings.hold && (!settings.holdHost || settings.holdHost===host) &&
    (settings.hold==='recipe-inspect' ? message.operation==='inspect' && !message.target :
      message.operation===(settings.hold===true?'inspect':settings.hold));
  const heldClone = settings.holdClone && message.operation==='clone';
  if(held || heldClone) { appendFileSync(${JSON.stringify(calls)},JSON.stringify({host,message,phase:'held'})+'\\n'); const timer=setInterval(()=>{ const next=JSON.parse(require('node:fs').readFileSync(${JSON.stringify(scenario)},'utf8')); if((!held || next.hold!==settings.hold) && (!heldClone || !next.holdClone)) {clearInterval(timer);send({type:'managed',result});}},20); } else send({type:'managed',result});
 }
});
`,
    { mode: 0o700 },
  );
  const suggestionReport = suggestHost
    ? await require("./manual-agent.js").installManualAgent(root, bin, true)
    : undefined;
  const profile = path.join(root, "profile");
  if (initialScenario.failBootstrap) {
    await mkdir(profile);
    await writeFile(
      path.join(profile, "settings.json"),
      JSON.stringify({
        version: 1,
        settings: {
          setupComplete: true,
          checkForUpdates: false,
          registeredHosts: ["fixture-cloud", "other-cloud", "version-cloud"].map((host) => ({
            host,
            codeFolder: "/remote/code",
          })),
        },
      }),
    );
  }
  const app = await launchApp(context, {
    fixture: "repository",
    ...(initialScenario.failBootstrap ? { args: [`--user-data-dir=${profile}`] } : {}),
    env: { PATH: bin },
    trackSidebarReads: trackSidebar,
  });
  if (failFirstChecklistSave) {
    await app.evaluate(({ app }) => {
      const load = process
        .getBuiltinModule("node:module")
        .createRequire(app.getAppPath() + "/package.json");
      const { SettingsStore } = load("./build/main/setup/settings.js");
      const update = SettingsStore.prototype.update;
      SettingsStore.prototype.update = function (patch, canCommit) {
        if (patch.registeredHosts?.some((host) => host.observation)) {
          SettingsStore.prototype.update = update;
          return Promise.reject(new Error("Fixture refused the first checklist write"));
        }
        return update.call(this, patch, canCommit);
      };
    });
  }
  const settleSidebar = async () => {
    await board.evaluate(() => window.desktop.sidebarInventory());
    if (trackSidebar) await settleFixtureSidebar(app);
  };

  fixtureCleanup(context).apps.push(async () => {
    for (const name of ["foom-host.gz", "manifest.json"]) {
      const backup = backups.get(name);
      if (backup) await writeFile(path.join(catalog, name), backup);
      else await rm(path.join(catalog, name), { force: true });
    }
  });
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/index.html")
      .setContentSize(1280, 1200),
  );
  await app.evaluate(({ shell }) => {
    globalThis.githubDeviceUrls = [];
    shell.openExternal = async (url) => {
      globalThis.githubDeviceUrls.push(url);
    };
  });
  const board = await boardPage(app);
  const repository = await board.evaluate(
    async () => (await window.desktop.workspace()).repositories[0].path,
  );
  // The repository preset only runs git init. Older Git (including Apple
  // Git 154) needs a commit at HEAD for worktree add -b to create a branch.
  if (initialScenario.failBootstrap)
    gitSync(["commit", "--allow-empty", "-qm", "Fixture base"], { cwd: repository });
  gitSync(["remote", "add", "origin", "git@forge.test:team/project.git"], { cwd: repository });
  const capture = async (name) => {
    if (["partial-facts", "repositories-per-host"].includes(name)) await assertAccessible(page);
    await captureHosts(app, page, name);
  };
  const updateScenario = async (value) => {
    await writeFile(`${scenario}.next`, JSON.stringify(value));
    await rename(`${scenario}.next`, scenario);
  };
  if (initialScenario.failBootstrap) return { app, board, calls, repository, updateScenario };
  const heldCloneCount = async () =>
    (await readFile(calls, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter(({ message, phase }) => message.operation === "clone" && phase === "held").length;
  await evaluateSettings(board, () =>
    window.desktop.saveSetup({
      agents: { claude: true, codex: true, agy: false, copilot: false, opencode: false, pi: false },
    }),
  );
  if (setupAgent) {
    await evaluateSettings(board, () =>
      window.desktop.saveSetup({ defaultAgent: "codex", hooks: false }),
    );
    for (const name of ["app", "docs-site", "integration", "release-tools", "ui-library"]) {
      const directory = path.join(root, name);
      gitSync(["init", "-q", directory]);
      gitSync(["remote", "add", "origin", `git@forge.test:team/${name}.git`], { cwd: directory });
      await app.evaluate(({ dialog }, repository) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [repository] });
      }, directory);
      assert.equal((await board.evaluate(() => window.desktop.addRepository())).name, name);
    }
  }
  if (suggestionReport) return { app, board, suggestionReport, calls };
  const page = await openSettingsScreen(board, "hosts");
  const navigation = page.getByRole("navigation", { name: "Settings sections" });
  await navigation.getByRole("button", { name: "Hosts", exact: true }).click();
  await expect(page.getByText("No hosts", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Add host", exact: true }).click();
  if (captureEnrollment) await capture("add-host");
  await page.getByLabel("SSH host", { exact: true }).fill("fixture-cloud");
  await page.getByRole("button", { name: "Add host", exact: true }).click();
  const card = page.getByRole("region", { name: "fixture-cloud", exact: true });
  const progressStatus = card.locator(".host-check-progress[role=status]");
  await expect(card.locator(".host-checks")).toHaveAttribute("aria-busy", "false");
  if (initialScenario.sshFailure) {
    await expect(card.getByText("Host key not trusted", { exact: true }).first()).toBeVisible();
    return {
      app,
      board,
      page,
      card,
      navigation,
      capture,
      updateScenario,
      knownHosts,
      calls,
    };
  }
  await expect(card.getByText("Pass · Host key trusted", { exact: true })).toBeVisible();
  await expect(
    card
      .locator(".host-check-row")
      .filter({ hasText: /^git/u })
      .getByText("Not found", { exact: true }),
  ).toHaveCount(1);
  await expect(
    card.getByRole("button", { name: "Attempt install codex", exact: true }),
  ).toBeVisible();
  await expect(
    card.locator(".host-check-row").getByText("SSH · Not checked", { exact: true }),
  ).toHaveCount(1);
  if (captureEnrollment) await capture("partial-facts");
  return {
    app,
    board,
    bin,
    page,
    card,
    navigation,
    progressStatus,
    capture,
    updateScenario,
    overflowInfo,
    heldCloneCount,
    platform,
    catalog,
    compressed,
    calls,
    cloneReason,
    settleSidebar,
    recipeCalls,
    setupArguments,
  };
}

test("Failed SSH bootstraps back off while a local worktree shell starts", {
  skip: process.platform === "win32",
  timeout: deadline(45000),
}, async (context) => {
  const { app, board, calls, repository, updateScenario } = await hostsFixture(context, false, {
    failBootstrap: true,
    holdBootstrap: true,
  });
  const attempts = async () =>
    (await readFile(calls, "utf8"))
      .split("\n")
      .filter((line) => line.includes('"phase":"bootstrap"'))
      .map((line) => JSON.parse(line).host);
  await expect.poll(async () => new Set(await attempts()).size).toBe(3);
  // Capture the main error before IPC replaces it with operation-failed.
  await app.evaluate(({ app }) => {
    const load = process
      .getBuiltinModule("node:module")
      .createRequire(app.getAppPath() + "/package.json");
    const { Workspace } = load("./build/main/workspace/workspace.js");
    const start = Workspace.prototype.startWorktree;
    Workspace.prototype.startWorktree = async function (...args) {
      Workspace.prototype.startWorktree = start;
      try {
        return await start.apply(this, args);
      } catch (error) {
        console.error("Fixture startWorktree failed:", error.stack ?? error);
        throw error;
      }
    };
  });
  // Hold the main process clock while failures settle. Slow runners must not
  // spend a retry interval between two otherwise consecutive sidebar reads.
  await app.evaluate(() => {
    const now = Date.now;
    const time = now();
    Date.now = () => time;
    globalThis.restoreClock = () => {
      Date.now = now;
    };
  });
  try {
    const shell = board.evaluate(
      (repository) =>
        window.desktop.startWorktree({ repository, branch: "fixture/local", run: "shell" }),
      repository,
    );
    try {
      await expect
        .poll(() =>
          board.evaluate(async () =>
            (await window.desktop.workspace()).terminals.some(
              (row) => row.kind === "shell" && !row.exited,
            ),
          ),
        )
        .toBe(true);
    } finally {
      await updateScenario({ failBootstrap: true });
      await shell;
    }
    const refresh = () =>
      board.evaluate(async () =>
        (await window.desktop.sidebarInventory()).machines
          .filter((machine) => machine.host !== null)
          .map((machine) => machine.available),
      );
    assert.deepEqual(await refresh(), [false, false, false]);
    await refresh();
    await refresh();
    // Startup sessions, fleet and worktree discovery can overlap on each host.
    const observed = await attempts();
    for (const host of new Set(observed))
      assert.ok(observed.filter((value) => value === host).length <= 3, JSON.stringify(observed));
  } finally {
    await app.evaluate(() => globalThis.restoreClock());
  }
});

test("Hosts requires a human Test and Add click for a config agent suggestion", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, board, suggestionReport, calls } = await hostsFixture(
    context,
    false,
    {},
    { suggestHost: true },
  );
  await board.locator(".config-gear").click();
  await board
    .getByRole("dialog", { name: "Foom config details and commands" })
    .getByRole("menuitem", { name: "Via Codex", exact: true })
    .click();
  const page = await waitForSettingsScreen(board);
  const host = page.getByLabel("SSH host", { exact: true });
  await expect(host).toHaveValue("user@worker");
  assert.equal(await readFile(calls, "utf8"), "");
  await host.fill("fixture-cloud");
  await page.getByRole("button", { name: "Test", exact: true }).click();
  const add = page.getByRole("button", { name: "Add host", exact: true });
  await expect(add).toBeEnabled();
  assert.match(await readFile(calls, "utf8"), /fixture-cloud/u);
  assert.deepEqual(
    await page.evaluate(async () => (await window.desktop.hosts({ action: "list" })).hosts),
    [],
  );
  // Hold the main reply after the real profile write and leave Hosts before it returns.
  await app.evaluate(({ app }) => {
    const load = process
      .getBuiltinModule("node:module")
      .createRequire(app.getAppPath() + "/package.json");
    const { Hosts } = load("./build/main/setup/hosts.js");
    const action = Hosts.prototype.action;
    const gate = Promise.withResolvers();
    Hosts.prototype.action = async function (...args) {
      const state = await action.apply(this, args);
      if (args[0].action === "add") {
        Hosts.prototype.action = action;
        globalThis.releaseSuggestedAdd = gate.resolve;
        await gate.promise;
      }
      return state;
    };
  });
  await add.click();
  await expect
    .poll(() => app.evaluate(() => typeof globalThis.releaseSuggestedAdd))
    .toBe("function");
  try {
    assert.deepEqual(
      await page.evaluate(async () =>
        (await window.desktop.hosts({ action: "list" })).hosts.map((row) => row.host),
      ),
      ["fixture-cloud"],
    );
    await page
      .getByRole("navigation", { name: "Settings sections" })
      .getByRole("button", { name: "General", exact: true })
      .click();
    await expect
      .poll(() => page.evaluate(() => window.desktop.settingsWindow.section()))
      .toBe("general");
  } finally {
    await app.evaluate(() => globalThis.releaseSuggestedAdd());
  }
  await expect
    .poll(async () => {
      const text = await readFile(suggestionReport, "utf8").catch(() => undefined);
      return text && JSON.parse(text).suggestion;
    })
    .toEqual({
      content: [{ type: "text", text: "added" }],
      structuredContent: { code: "added" },
      isError: false,
    });
});

test("Hosts setup agent dialog launches locally, keeps Settings open and rechecks on exit", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { board, app, page, card, navigation, setupArguments, updateScenario, calls } =
    await hostsFixture(context, false, {}, { setupAgent: true });
  const action = card.getByRole("button", { name: "Set up with an agent…" });
  const status = card.locator(".host-summary-row").getByRole("status");
  await card.getByRole("button", { name: "Collapse fixture-cloud" }).click();
  await expect(action).toBeVisible();
  await expect(action).toHaveClass("primary");
  const dialog = page.getByRole("dialog", { name: "Set up fixture-cloud with an agent" });
  const picker = dialog.getByRole("combobox", { name: "Agent" });
  await action.click();
  await expect(picker).toBeFocused();
  await expect(picker).toHaveValue("codex");
  await expect(picker.locator("option")).toHaveText(["Claude Code", "Codex"]);
  await expect(
    dialog.getByRole("checkbox", { name: "Record discovered requirements" }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(action).toBeFocused();
  await action.click();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await action.click();
  await page.mouse.click(5, 5);
  await expect(dialog).toBeHidden();

  await action.click();
  const repo = dialog.getByRole("checkbox", { name: "shell-fixture" });
  const filter = dialog.getByRole("searchbox", { name: "Filter repositories" });
  const start = dialog.getByRole("button", { name: "Start agent" });
  await expect(start).toBeDisabled();
  await filter.fill("no match");
  await expect(repo).toBeHidden();
  await filter.fill("shell");
  await repo.check();
  await filter.fill("no match");
  await expect(repo).toBeVisible();
  await expect(repo).toBeChecked();
  await expect(dialog.getByRole("checkbox")).toHaveCount(1);
  await expect(start).toBeEnabled();
  await filter.press("Enter");
  await expect(dialog).toBeVisible();
  await expect(start).toBeEnabled();
  await expect.poll(() => readFile(setupArguments, "utf8").catch(() => "")).toBe("");
  await filter.clear();
  await expect(dialog.getByRole("checkbox")).toHaveCount(6);
  assert.ok(
    await dialog
      .locator(".host-setup-repositories")
      .evaluate((list) => list.scrollHeight > list.clientHeight),
  );
  await picker.focus();
  await captureHosts(app, page, "1263/setup-dialog", dialog);
  const checkedAt = () =>
    page.evaluate(
      async () =>
        (await window.desktop.hosts({ action: "progress" })).hosts[0].observation.checkedAt,
    );
  const before = await checkedAt();
  const beforeCalls = await readFile(calls, "utf8");
  await start.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(navigation).toBeVisible();
  await expect(status).toHaveText("Setting up · Codex");
  await expect(action).toHaveCount(0);
  await expect
    .poll(() => readFile(setupArguments, "utf8").catch(() => ""))
    .toContain("fixture-cloud");
  const invocation = JSON.parse(await readFile(setupArguments, "utf8"));
  assert.equal(invocation.agent, "codex");
  const [brief] = invocation.args.filter((argument) =>
    argument.includes("git@forge.test:team/project.git"),
  );
  assert.ok(brief.startsWith("Prepare the registered SSH host"));
  assert.match(brief, /"host":"fixture-cloud","codeFolder":"\/remote\/account\/foom"/u);
  assert.match(
    brief,
    /"repository":"shell-fixture","origin":"git@forge\.test:team\/project\.git"/u,
  );
  assert.doesNotMatch(brief, /docs-site|release-tools|ui-library/u);
  const launchCalls = (await readFile(calls, "utf8")).slice(beforeCalls.length).trim();
  assert.deepEqual(
    launchCalls.split("\n").map((line) => JSON.parse(line).message),
    [{ type: "ssh" }],
    "Launching the local agent uses one SSH probe without remote management",
  );
  const request = async (extra = {}) =>
    page.evaluate(async (extra) => {
      const { repositories } = await window.desktop.workspace();
      const { hosts } = await window.desktop.hosts({ action: "progress" });
      const { registrationId, codeFolder } = hosts.find(({ host }) => host === "fixture-cloud");
      return window.desktop.hosts({
        action: "setup-agent",
        host: "fixture-cloud",
        registrationId,
        codeFolder,
        agent: "codex",
        repositories: [repositories[0].path],
        ...extra,
      });
    }, extra);
  assert.equal((await request()).setupAgentFailure, "setup-running");
  await assert.rejects(request({ prompt: "renderer text" }), /foom-error:operation-failed/u);
  await card.getByRole("button", { name: "Expand fixture-cloud" }).click();
  const show = card.getByRole("button", { name: "Show agent" });
  await expect(show).toBeVisible();
  await captureHosts(app, page, "1263/setup-running", card);

  await show.click();
  await expect(navigation).toBeVisible();
  const tile = board
    .getByRole("group", { name: "Terminal tiles" })
    .locator('.terminal-tile[data-empty="false"]');
  await expect(tile).toHaveCount(1);
  await updateScenario({ askSetup: true });
  await expect(tile.getByRole("img", { name: "Needs you", exact: true })).toBeVisible();
  await openSettingsScreen(board, "hosts");
  await navigation.getByRole("button", { name: "Hosts", exact: true }).click();
  await expect(status).toHaveText("Setting up · Codex");
  await updateScenario({
    finishSetup: true,
    facts: { tools: [{ id: "git", state: "ready", signIn: "unknown" }] },
  });
  await expect.poll(checkedAt).toBeGreaterThan(before);
  await expect(card.locator(".host-summary-row").getByText("Ready", { exact: true })).toBeVisible();
  await expect(action).not.toHaveClass("primary");
  await expect(navigation).toBeVisible();
  assert.match((await readFile(calls, "utf8")).slice(beforeCalls.length), /"operation":"inspect"/u);
  await expect
    .poll(() =>
      board.evaluate(async () => {
        const { terminals } = await window.desktop.workspace();
        return terminals.find((terminal) => terminal.agent === "codex")?.exited;
      }),
    )
    .toBe(true);
  await page.bringToFront();
  await expect(navigation).toBeVisible();
  await expect(
    board
      .getByRole("group", { name: "Terminal tiles" })
      .locator('.terminal-tile[data-empty="false"]'),
  ).toHaveCount(1);

  await openSettingsScreen(board, "hosts");
  await navigation.getByRole("button", { name: "Hosts", exact: true }).click();
  await expect(card).toBeVisible();
  const expand = card.getByRole("button", { name: "Expand fixture-cloud" });
  if (await expand.isVisible()) await expand.click();
  const check = card.getByRole("button", { name: "Check capabilities", exact: true });
  const ssh = card.locator(".host-check-row").filter({
    has: page.getByRole("button", { name: "Reload SSH", exact: true }),
  });
  await updateScenario({ sshFailure: "changed" });
  await expect(ssh.getByText("Pass · Host key trusted", { exact: true })).toBeVisible();
  await expect(action).toBeVisible();
  await action.click();
  await picker.selectOption("claude");
  await repo.check();
  await start.click();
  await expect(dialog.getByRole("alert")).toContainText("The SSH host key changed.");
  await captureHosts(app, page, "1378/setup-refusal", dialog);
  await dialog.getByRole("button", { name: "Review host key" }).click();
  await expect(dialog).toBeHidden();
  await expect(ssh.getByText("Host key changed", { exact: true })).toBeVisible();
  await expect(action).toHaveCount(0);

  const beforeRestored = (await readFile(calls, "utf8")).length;
  await updateScenario({ hold: "repository" });
  await check.click();
  await expect
    .poll(async () => (await readFile(calls, "utf8")).slice(beforeRestored))
    .toMatch(/"operation":"repository".*"phase":"held"/u);
  await expect(ssh.getByText("Host key changed", { exact: true })).toBeVisible();
  await expect(action).toHaveCount(0);
  await updateScenario({});
  await expect(ssh.getByText("Pass · Host key trusted", { exact: true })).toBeVisible();
  await expect(action).toBeVisible();

  await updateScenario({ sshFailure: "changed", controlMasterActive: true });
  await ssh.getByRole("button", { name: "Reload SSH", exact: true }).click();
  await expect(ssh.getByText("Host key changed", { exact: true })).toBeVisible();
  await expect(action).toHaveCount(0);

  await updateScenario({});
  await check.click();
  await expect(ssh.getByText("Pass · Host key trusted", { exact: true })).toBeVisible();
  await expect(action).toBeVisible();
  const refreshed = await page.evaluate(() =>
    window.desktop.hosts({ action: "refresh", host: "fixture-cloud" }),
  );
  assert.equal(refreshed.hosts[0].result.ok, true);

  await updateScenario({ sshFailure: "unknown" });
  assert.equal((await request()).setupAgentFailure, "host-key-unknown");
  await expect(ssh.getByText("Host key not trusted", { exact: true })).toBeVisible();
  await expect(ssh.getByRole("button", { name: "Trust host key…", exact: true })).toBeEnabled();
  await expect(action).toHaveCount(0);
});

test("Hosts setup refuses replaced registrations and routes disabled agents to Global", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, card, navigation, updateScenario, calls } = await hostsFixture(
    context,
    false,
    {},
    { setupAgent: true },
  );
  const setupButton = () => card.getByRole("button", { name: "Set up with an agent…" });
  const dialog = page.getByRole("dialog", { name: /^Set up .* with an agent$/u });
  const start = dialog.getByRole("button", { name: "Start agent" });
  const repository = dialog.getByRole("checkbox", { name: "shell-fixture" });

  const stale = await page.evaluate(async () => {
    const host = "fixture-cloud";
    const { hosts } = await window.desktop.hosts({
      action: "rename",
      host,
      nickname: "Former worker",
    });
    const { registrationId, codeFolder } = hosts.find((entry) => entry.host === host);
    const { repositories } = await window.desktop.workspace();
    return { host, registrationId, codeFolder, repositories: [repositories[0].path] };
  });
  await expect(
    card.getByRole("button", { name: /^(Expand|Collapse) Former worker$/u }),
  ).toBeVisible();
  await setupButton().click();
  await expect(dialog).toHaveAccessibleName("Set up Former worker with an agent");
  await repository.check();
  await expect(start).toBeEnabled();
  const current = await page.evaluate(async ({ host, codeFolder }) => {
    await window.desktop.hosts({ action: "remove", host });
    const { hosts } = await window.desktop.hosts({
      action: "add",
      host,
      codeFolder,
      nickname: "Replacement worker",
    });
    return hosts.find((entry) => entry.host === host);
  }, stale);
  assert.notEqual(current.registrationId, stale.registrationId);
  const refusal = await page.evaluate(
    (target) => window.desktop.hosts({ action: "setup-agent", agent: "codex", ...target }),
    stale,
  );
  assert.equal(refusal.setupAgentFailure, "host-changed");
  await expect(dialog).toHaveAccessibleName("Set up Former worker with an agent");
  await expect(dialog.getByRole("alert")).toHaveText(
    "The host registration changed. Reopen setup from Hosts.",
  );
  await expect(start).toBeDisabled();
  await captureHosts(app, page, "1378/setup-host-changed", dialog);
  await dialog.getByRole("button", { name: "Cancel" }).click();

  await page.evaluate(
    ({ host, codeFolder }) => window.desktop.hosts({ action: "preflight", host, codeFolder }),
    current,
  );
  await setupButton().click();
  await expect(dialog).toHaveAccessibleName("Set up Replacement worker with an agent");
  await dialog.getByRole("combobox", { name: "Agent" }).selectOption("claude");
  await repository.check();
  // Pause the SSH admission after Start so enablement can change before dispatch.
  const sshBefore = (await readFile(calls, "utf8")).length;
  await updateScenario({ holdSetupSsh: true });
  await start.click();
  await expect
    .poll(async () => (await readFile(calls, "utf8")).slice(sshBefore))
    .toContain('"phase":"setup-ssh-held"');
  await page.evaluate(async () => {
    const { settings } = await window.desktop.setupState();
    await window.desktop.saveSetup({ agents: { ...settings.agents, claude: false } });
  });
  await updateScenario({});
  const alert = dialog.getByRole("alert");
  await expect(alert).toContainText("The local agent is turned off.");
  await captureHosts(app, page, "1378/setup-agent-disabled", dialog);
  await alert.getByRole("button", { name: "Open Agents settings" }).click();
  await expect(dialog).toBeHidden();
  await expect(navigation.getByRole("button", { name: "Agents", exact: true })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Global", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const enable = page.getByRole("checkbox", { name: "Enable Claude Code", exact: true });
  await expect(enable).toBeVisible();
  await expect(enable).not.toBeChecked();
  await captureHosts(app, page, "1378/setup-agent-enable", page.locator(".agents-scoped"));
});

test("Hosts setup can start local Claude Code for an unavailable remote machine", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const scenario = {
    inventoryFailure: "folder-missing",
    origin: "origin-auth",
    facts: {
      folder: { state: "fail", reason: "folder-missing" },
      tools: [
        { id: "git", state: "ready", signIn: "unknown" },
        { id: "gh", state: "missing", signIn: "unknown" },
      ],
      agents: ["claude", "codex", "agy", "copilot", "opencode", "pi"].map((id) => ({
        id,
        state: "missing",
      })),
    },
  };
  const { board, app, page, card, setupArguments, updateScenario } = await hostsFixture(
    context,
    false,
    {},
    { setupAgent: true },
  );
  const { repositories } = await page.evaluate(() => window.desktop.workspace());
  for (const [name, url] of [
    ["shell-fixture", "git@github.com:fixtures/project.git"],
    ["app", "https://gitlab.com/fixtures/app.git"],
  ]) {
    const repository = repositories.find((repo) => repo.name === name);
    gitSync(["remote", "set-url", "origin", url], { cwd: repository.path });
  }
  await updateScenario(scenario);
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await expect(card.getByText("Code folder does not exist", { exact: true })).toBeVisible();
  await expect(
    card
      .locator(".host-check-row")
      .filter({ hasText: "GitHub" })
      .getByText("SSH · key not accepted"),
  ).toBeVisible();
  await expect(
    card
      .locator(".host-check-row")
      .filter({ hasText: "GitLab" })
      .getByText("HTTPS · authentication failed"),
  ).toBeVisible();
  await expect(card.locator(".host-checks")).toHaveAttribute("aria-busy", "false");
  await page.evaluate(() =>
    window.desktop.saveSetup({
      agents: { claude: true, codex: true, agy: true, copilot: true, opencode: true, pi: true },
      agentArguments: {
        claude: [...Array.from({ length: 15 }, () => "x".repeat(4096)), "x".repeat(3000)],
      },
    }),
  );
  await expect(
    card.locator(".host-check-row").filter({ hasText: "GitHub CLI" }).getByText("Not found"),
  ).toBeVisible();
  await expect(card.getByText("0 of 6 ready", { exact: true })).toBeVisible();
  const inventory = await board.evaluate(() => window.desktop.sidebarInventory());
  assert.equal(inventory.machines.find(({ host }) => host === "fixture-cloud").available, false);
  const action = card.getByRole("button", { name: "Set up with an agent…" });
  const dialog = page.getByRole("dialog", { name: "Set up fixture-cloud with an agent" });
  await action.click();
  await dialog.getByRole("combobox", { name: "Agent" }).selectOption("claude");
  await dialog.getByRole("checkbox", { name: "shell-fixture" }).check();
  const start = dialog.getByRole("button", { name: "Start agent" });
  const project = repositories.find(({ name }) => name === "shell-fixture");
  gitSync(["remote", "remove", "origin"], { cwd: project.path });
  await start.click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "Local Git origin unavailable. Check the selected repositories.",
  );
  await assert.rejects(access(setupArguments), { code: "ENOENT" });
  gitSync(["remote", "add", "origin", `git@github.com:fixtures/${"project".repeat(240)}.git`], {
    cwd: project.path,
  });
  await start.click();
  const alert = dialog.getByRole("alert");
  await expect(alert).toContainText("The agent’s default arguments are invalid.");
  await assert.rejects(access(setupArguments), { code: "ENOENT" });
  await captureHosts(app, page, "1378/setup-arguments-invalid", dialog);
  await alert.getByRole("button", { name: "Open Agents settings" }).click();
  await expect(page.getByRole("tab", { name: "Global", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.evaluate(() => window.desktop.saveSetup({ agentArguments: { claude: [] } }));
  gitSync(["remote", "set-url", "origin", "git@github.com:fixtures/project.git"], {
    cwd: project.path,
  });
  await page.getByRole("button", { name: "Hosts", exact: true }).click();
  await action.click();
  await dialog.getByRole("combobox", { name: "Agent" }).selectOption("claude");
  await dialog.getByRole("checkbox", { name: "shell-fixture" }).check();
  await start.click();
  await expect(dialog).toBeHidden();
  await expect
    .poll(async () => JSON.parse(await readFile(setupArguments, "utf8").catch(() => "{}")).agent)
    .toBe("claude");
  await updateScenario({ ...scenario, finishSetup: true });
  await expect
    .poll(async () => {
      const { terminals } = await board.evaluate(() => window.desktop.workspace());
      return terminals.find(({ agent }) => agent === "claude")?.exited;
    })
    .toBe(true);
});

test("Hosts repository reloads bypass the SSH master and update the completed SSH row", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { page, card, updateScenario } = await hostsFixture(context);
  const check = card.getByRole("button", { name: "Check capabilities", exact: true });
  const ssh = card.locator(".host-check-row").filter({
    has: page.getByRole("button", { name: "Reload SSH", exact: true }),
  });
  const action = card.getByRole("button", { name: "Set up with an agent…" });
  for (const kind of ["origin", "checkout"]) {
    await expect(ssh.getByText("Pass · Host key trusted", { exact: true })).toBeVisible();
    await expect(action).toBeVisible();
    await updateScenario({ sshFailure: "changed", controlMasterActive: true });
    const state = await page.evaluate(async (kind) => {
      const { repositories } = await window.desktop.workspace();
      return window.desktop.hosts({
        action: "reload",
        host: "fixture-cloud",
        target: { kind, repository: repositories[0].path },
      });
    }, kind);
    assert.deepEqual(state.preflight.ssh, { state: "fail", reason: "host-key-changed" });
    await expect(ssh.getByText("Host key changed", { exact: true })).toBeVisible();
    await expect(action).toHaveCount(0);
    await updateScenario({});
    await check.click();
    await expect(check).toBeEnabled();
  }
});

test("Hosts reports a key change on the standalone Linux libc probe", {
  skip: process.platform !== "linux",
  timeout: deadline(60000),
}, async (context) => {
  const { page, card, updateScenario } = await hostsFixture(context);
  const ssh = card.locator(".host-check-row").filter({
    has: page.getByRole("button", { name: "Reload SSH", exact: true }),
  });
  await expect(ssh.getByText("Pass · Host key trusted", { exact: true })).toBeVisible();
  await updateScenario({ libcKeyChanged: true });
  await ssh.getByRole("button", { name: "Reload SSH", exact: true }).click();
  await expect(ssh.getByText("Host key changed", { exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: "Set up with an agent…" })).toHaveCount(0);
});

test("first-use repository launch exposes each fixed clone failure and Settings has no clone control", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { board, page, card, cloneReason, calls, capture } = await hostsFixture(context);
  await expect(card.getByRole("button", { name: "Clone here", exact: true })).toHaveCount(0);
  await capture("no-clone-control");
  for (const reason of [
    "origin-auth",
    "origin-host-key",
    "origin-unreachable",
    "timed-out",
    "checkout-invalid",
  ]) {
    await writeFile(cloneReason, reason);
    const message = await board.evaluate(async () => {
      const repository = (await window.desktop.workspace()).repositories[0].path;
      try {
        await window.desktop.sidebarCommand({
          kind: "repository-launch",
          repository,
          host: "fixture-cloud",
          run: "shell",
        });
        return "unexpected success";
      } catch (error) {
        return error.message;
      }
    });
    assert.ok(message.includes(`foom-error:${reason}`), message);
    assert.ok(!message.includes("RAW GIT SECRET"));
  }
  const recorded = (await readFile(calls, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(recorded.filter(({ message }) => message.operation === "clone").length, 5);
  await board.getByRole("button", { name: "Actions for shell-fixture", exact: true }).click();
  await board.getByRole("menuitem", { name: "New worktree", exact: true }).click();
  await expect(board.getByRole("menuitem", { name: "fixture-cloud", exact: true })).toBeVisible();
  for (const mode of ["light", "dark"]) {
    await page.evaluate(
      (mode) => window.desktop.saveSetup({ interfaceTheme: `eclipse-${mode}` }),
      mode,
    );
    await expect
      .poll(() => board.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches))
      .toBe(mode === "dark");
    await board.screenshot({ path: evidencePath(`1074/sidebar-first-use-${mode}.png`) });
  }
  await board.keyboard.press("Escape");
  await board.keyboard.press("Escape");
  await closeSettingsScreen(page);
  await writeFile(cloneReason, "origin-auth");
  await board.getByRole("button", { name: "Actions for shell-fixture", exact: true }).click();
  await board.getByRole("menuitem", { name: "New agent", exact: true }).click();
  await board.getByRole("menuitem", { name: "fixture-cloud", exact: true }).click();
  await board.getByRole("menuitem", { name: "Claude Code", exact: true }).click();
  const failure = board.getByRole("region", { name: "Tile 1: Claude Code", exact: true });
  await expect(failure).toContainText(
    "Configure Git access on the host: HTTPS through gh, a deploy key, or ssh-agent.",
  );
  await expect(failure).not.toContainText("RAW GIT SECRET");
  for (const mode of ["light", "dark"]) {
    await evaluateSettings(
      board,
      (mode) => window.desktop.saveSetup({ interfaceTheme: `eclipse-${mode}` }),
      mode,
    );
    await expect
      .poll(() => board.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches))
      .toBe(mode === "dark");
    await board.screenshot({ path: evidencePath(`1074/origin-auth-hints-${mode}.png`) });
  }
});

test("Hosts edits names during checks and enrolls optional nicknames", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, card, updateScenario, calls } = await hostsFixture(context, true);
  const name = card.getByRole("button", { name: "Rename fixture-cloud", exact: true });
  await expect(name.locator("svg")).toBeVisible();
  await updateScenario({ hold: true });
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await expect
    .poll(async () => (await readFile(calls, "utf8")).includes('"phase":"held"'))
    .toBe(true);
  await name.click();
  await card.getByLabel("Host nickname", { exact: true }).fill("During check");
  await card.getByRole("button", { name: "Save name", exact: true }).click();
  await expect(card.getByRole("button", { name: "Rename During check" })).toBeVisible();
  await captureHosts(app, page, "renamed-during-check");
  await updateScenario({});
  await expect(card.getByRole("button", { name: "Check capabilities", exact: true })).toBeEnabled();
  await expect(card.getByRole("button", { name: "Rename During check" })).toBeVisible();
  await page.getByRole("button", { name: "Add host", exact: true }).click();
  await page.getByLabel("SSH host", { exact: true }).fill("other-cloud");
  const nickname = page.getByLabel("Nickname (optional)");
  await nickname.fill("DURING CHECK");
  await expect(page.getByRole("alert")).toHaveText("Name already used");
  await expect(page.getByRole("button", { name: "Add host", exact: true })).toBeDisabled();
  await nickname.fill("Build box");
  await captureHosts(app, page, "add-nickname");
  await page.getByRole("button", { name: "Add host", exact: true }).click();
  const other = page.getByRole("region", { name: "other-cloud", exact: true });
  await expect(other.getByRole("button", { name: "Rename Build box", exact: true })).toBeVisible();
  const persisted = await page.evaluate(() => window.desktop.setupState());
  assert.equal(
    persisted.settings.registeredHosts.find((entry) => entry.host === "fixture-cloud").nickname,
    "During check",
  );
  assert.equal(
    persisted.settings.registeredHosts.find((entry) => entry.host === "other-cloud").nickname,
    "Build box",
  );
  await assertAccessible(page);
});

test("Hosts authorizes SSH hosts and validates nicknames without remote calls", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, card, navigation, calls } = await hostsFixture(context, true);
  const nicknameCapture = (name) => captureHosts(app, page, `nickname-${name}`);
  const nickname = "Build/gpu (🦖 👩🏽‍💻)";
  const rename = card.getByRole("button", { name: `Rename ${nickname}`, exact: true });
  await nicknameCapture("default");
  const beforeRename = (await readFile(calls, "utf8")).split("\n").filter(Boolean).length;
  await card.getByRole("button", { name: "Rename fixture-cloud", exact: true }).click();
  await card.getByLabel("Host nickname", { exact: true }).fill(nickname);
  await nicknameCapture("editing");
  await card.getByRole("button", { name: "Save name", exact: true }).click();
  await expect(rename).toBeVisible();
  assert.equal((await readFile(calls, "utf8")).split("\n").filter(Boolean).length, beforeRename);
  await expect(card.getByText("fixture-cloud", { exact: true })).toBeVisible();
  await nicknameCapture("renamed");
  // A nickname may claim a temporarily unused default; restoring that default must refuse.
  await page.getByRole("button", { name: "Add host", exact: true }).click();
  await page.getByLabel("SSH host", { exact: true }).fill("other-cloud");
  await page.getByRole("button", { name: "Add host", exact: true }).click();
  const otherCard = page.getByRole("region", { name: "other-cloud", exact: true });
  await expect(
    otherCard.getByRole("button", { name: "Check capabilities", exact: true }),
  ).toBeEnabled();
  await otherCard.getByRole("button", { name: "Rename other-cloud", exact: true }).click();
  await otherCard.getByLabel("Host nickname", { exact: true }).fill("fixture-cloud");
  await otherCard.getByRole("button", { name: "Save name", exact: true }).click();
  await expect(
    otherCard.getByRole("button", { name: "Rename fixture-cloud", exact: true }),
  ).toBeVisible();
  await rename.click();
  await card.getByLabel("Host nickname", { exact: true }).fill("");
  await expect(card.getByRole("alert")).toHaveText("Name already used");
  await expect(card.getByRole("button", { name: "Save name", exact: true })).toBeDisabled();
  await card.getByLabel("Host nickname", { exact: true }).press("Enter");
  assert.equal(
    await page.evaluate(
      async () =>
        (await window.desktop.setupState()).settings.registeredHosts.find(
          (host) => host.host === "fixture-cloud",
        ).nickname,
    ),
    nickname,
  );
  await nicknameCapture("reset-collision");
  await card.getByRole("button", { name: "Cancel", exact: true }).click();
  await otherCard.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(otherCard).toHaveCount(0);

  await rename.click();
  const bidiName = "build\u202egpu";
  await card.getByLabel("Host nickname", { exact: true }).fill(bidiName);
  await expect(card.getByRole("alert")).toHaveText(
    "Use 1–40 visible characters. Use single spaces within the name.",
  );
  await expect(card.getByRole("button", { name: "Save name", exact: true })).toBeDisabled();
  await assert.rejects(
    page.evaluate(
      (nickname) => window.desktop.hosts({ action: "rename", host: "fixture-cloud", nickname }),
      bidiName,
    ),
    /foom-error:operation-failed/,
  );
  await nicknameCapture("invalid");
  await card.getByLabel("Host nickname", { exact: true }).press("Escape");
  await navigation.getByRole("button", { name: "Repositories", exact: true }).click();
  await expect(page.getByRole("heading", { name: nickname, exact: true })).toBeVisible();
  await nicknameCapture("repositories");
  await navigation.getByRole("button", { name: "Hosts", exact: true }).click();
  await expect(card.getByRole("button", { name: "Check capabilities", exact: true })).toBeEnabled();
  await expect(rename).toBeVisible();
  await rename.click();
  await card.getByLabel("Host nickname", { exact: true }).fill("");
  await card.getByLabel("Host nickname", { exact: true }).press("Enter");
  await expect(
    card.getByRole("button", { name: "Rename fixture-cloud", exact: true }),
  ).toBeVisible();
  await nicknameCapture("reset");
});

test("Hosts shows independent inspection and repository check progress", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, card, progressStatus, capture, updateScenario } = await hostsFixture(context);
  await assertAccessible(page);
  await updateScenario({ hold: true });
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await expect(page.getByRole("button", { name: "Add host", exact: true })).toBeEnabled();
  await expect(progressStatus).toHaveText("Checking host…");
  await expect(card.locator(".host-throbber")).toBeVisible();
  await capture("progress-inspect");
  await updateScenario({});
  await expect(card.getByRole("button", { name: "Check capabilities", exact: true })).toBeEnabled();
  const checkingOrigin = {
    hold: "origin",
    facts: { tools: [{ id: "git", state: "ready", signIn: "unknown" }] },
  };
  await updateScenario(checkingOrigin);
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await expect(progressStatus).toHaveText("Checking Git access · shell-fixture (1 of 1)");
  await expect(card.locator(".host-throbber")).toBeVisible();
  const originRow = card.locator(".host-check-row").filter({ hasText: "forge.test" });
  const checkoutRow = card.locator(".host-check-row").filter({ hasText: "Repository checkout" });
  await expect(originRow).toContainText("Checking…");
  await expect(checkoutRow).toHaveCount(0);
  const workingSymbol = originRow.locator(".host-work .host-symbol");
  const assertSpinnerCentered = async () => {
    await expect(workingSymbol).toHaveCSS("translate", "0px -50%");
    await expect(workingSymbol).toHaveCSS("transform", "none");
    await expect(workingSymbol).toHaveCSS("animation-name", "host-spin");
    // Sample the actual CSS animation at quarter turns, without wall-clock waits.
    const centers = await workingSymbol.evaluate(async (symbol) => {
      const animation = symbol.getAnimations()[0];
      animation.pause();
      const centers = [];
      try {
        for (const time of [0, 250, 500, 750]) {
          animation.currentTime = time;
          await new Promise(requestAnimationFrame);
          const bounds = symbol.getBoundingClientRect();
          const row = symbol.closest(".host-check-row").getBoundingClientRect();
          centers.push({
            x: bounds.x + bounds.width / 2 - row.x,
            y: bounds.y + bounds.height / 2 - row.y - row.height / 2,
            rotate: getComputedStyle(symbol).rotate,
          });
        }
      } finally {
        animation.play();
      }
      return centers;
    });
    assert.equal(new Set(centers.map(({ rotate }) => rotate)).size, 4);
    for (const center of centers) {
      assert.ok(Math.abs(center.x - centers[0].x) < 0.1, JSON.stringify(centers));
      assert.ok(Math.abs(center.y - centers[0].y) < 0.1, JSON.stringify(centers));
      // The row's bottom border can offset its border-box center by half a pixel.
      assert.ok(Math.abs(center.y) < 1, JSON.stringify(centers));
    }
  };
  await assertSpinnerCentered();
  await originRow.screenshot({ path: evidencePath("1041/check-row-spinner.png") });
  await expect(card.locator(".host-throbber")).toHaveCSS("animation-name", "host-check-spin");
  await capture("progress-origin");
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/settings.html")
      .setContentSize(960, 960),
  );
  const progressBounds = await card.locator(".host-summary-row").evaluate((heading) => ({
    width: heading.clientWidth,
    scroll: heading.scrollWidth,
  }));
  assert.ok(progressBounds.scroll <= progressBounds.width + 1);
  await capture("progress-origin-narrow");
  await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === "app://bundle/settings.html",
    );
    window.setMinimumSize(600, 640);
    window.setContentSize(640, 960);
  });
  await expect.poll(() => page.evaluate(() => matchMedia("(max-width: 650px)").matches)).toBe(true);
  await assertSpinnerCentered();
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/settings.html")
      .setContentSize(1280, 1200),
  );
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(card.locator(".host-throbber")).toHaveCSS("animation-name", "none");
  await expect(workingSymbol).toHaveCSS("animation-name", "none");
  await capture("progress-origin-reduced");
  // Release origin, then hold checkout: the step text still advances without animation.
  await updateScenario({ ...checkingOrigin, hold: "repository" });
  await expect(progressStatus).toHaveText("Checking checkout · shell-fixture (1 of 1)");
  await expect(originRow).toContainText("SSH ✓");
  await expect(checkoutRow).toHaveCount(0);
  await capture("progress-checkout-reduced");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await capture("progress-checkout");
  await updateScenario({ ...checkingOrigin, hold: false });
  await expect(card.getByRole("button", { name: "Check capabilities", exact: true })).toBeEnabled();
  await expect(card.locator(".host-throbber")).toHaveCount(0);
  await expect(checkoutRow).toHaveCount(0);
  await capture("progress-result");
});

test("Hosts renders Git failures and platform capability diagnostics", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, card, platform, capture, updateScenario } = await hostsFixture(context);
  await updateScenario({
    facts: {
      tools: [
        { id: "git", state: "ready", signIn: "unknown" },
        { id: "gh", state: "ready", signIn: "signed-out" },
      ],
    },
    origin: "origin-auth",
  });
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await expect(card.getByText("SSH · key not accepted", { exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: "Fix", exact: true })).toHaveCount(0);
  await captureHosts(app, page, "1261/failure", card);
  await card.getByRole("button", { name: "Change folder", exact: true }).click();
  await card.getByLabel("Code folder", { exact: true }).fill("~/new-code");
  await card.getByRole("button", { name: "Save", exact: true }).click();
  await expect(card.getByRole("button", { name: "Check capabilities", exact: true })).toBeEnabled();
  await expect(card.getByText("/remote/account/new-code", { exact: true })).toBeVisible();
  // Each fixed no-prompt Git failure is rendered in the host checklist.
  for (const [reason, label] of [
    ["origin-auth", "key not accepted"],
    ["origin-host-key", "Origin SSH host key is not trusted"],
    ["origin-unreachable", "Origin unreachable"],
    ["timed-out", "Git operation timed out"],
    ["checkout-invalid", "Checkout validation failed"],
  ]) {
    await updateScenario({
      facts: { tools: [{ id: "git", state: "ready", signIn: "unknown" }] },
      origin: reason,
    });
    await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
    await expect(
      card
        .locator(".host-check-row")
        .filter({ hasText: "forge.test" })
        .locator(".host-status > span:last-child"),
    ).toHaveText(`SSH · ${label}`);
  }
  // Available facts do not claim a Keychain or Remote Login diagnosis.
  await updateScenario({
    facts: {
      requirements: {
        distro: "darwin",
        libc: "supported",
        packageManager: "brew",
        mac: { commandLineTools: false, protectedFolder: true, staysAwake: false },
      },
      tools: [
        { id: "git", state: "missing", signIn: "unknown" },
        { id: "gh", state: "ready", signIn: "unknown" },
      ],
    },
  });
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await expect(card.getByText("Warning · Protected folder", { exact: true })).toBeVisible();
  await expect(card.getByText("Do this on the Mac", { exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: "Install git", exact: true })).toHaveCount(0);
  await capture("fresh-mac");
  await updateScenario({
    facts: {
      requirements: {
        distro: "darwin",
        libc: "supported",
        packageManager: "brew",
        mac: { commandLineTools: true, protectedFolder: false, staysAwake: true },
      },
    },
  });
  await card.getByRole("button", { name: "Reload Code folder", exact: true }).click();
  await expect(card.getByText("Pass · Valid", { exact: true })).toBeVisible();
  await expect(card.getByText("Do this on the Mac", { exact: true })).toBeVisible();
  await expect(card.getByText("Warning · Sleeps when idle", { exact: true })).toBeVisible();
  await updateScenario({
    facts: { requirements: { distro: "unknown", libc: "supported", packageManager: "none" } },
  });
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await expect(card.getByRole("button", { name: "Check capabilities", exact: true })).toBeEnabled();
  await expect(card.getByRole("button", { name: /^Install/u })).toHaveCount(0);
  await capture("no-recipe");
  if (platform === "linux") {
    await updateScenario({ musl: true });
    await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
    await expect(card.getByText("Unsupported · musl libc", { exact: true })).toBeVisible();
    await capture("unsupported-platform");
  }
});

test("Hosts shows readiness and read-only checkouts with explicit origin trust", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, card, capture, updateScenario, calls } = await hostsFixture(context);
  await card.getByRole("button", { name: "Change folder", exact: true }).click();
  await card.getByLabel("Code folder", { exact: true }).fill("~/new-code");
  await card.getByRole("button", { name: "Save", exact: true }).click();
  await expect(card.getByRole("button", { name: "Check capabilities", exact: true })).toBeEnabled();
  const ready = {
    facts: {
      tools: [
        { id: "git", state: "ready", signIn: "unknown" },
        { id: "gh", state: "ready", signIn: "signed-in" },
      ],
      agents: [
        { id: "claude", state: "ready", signIn: "signed-in" },
        { id: "codex", state: "ready", signIn: "signed-in" },
        { id: "agy", state: "ready", signIn: "signed-in" },
        { id: "copilot", state: "ready", signIn: "signed-in" },
        { id: "opencode", state: "ready", signIn: "signed-in" },
        { id: "pi", state: "ready", signIn: "signed-in" },
      ],
      folder: { state: "pass" },
    },
    checkout: "clean",
  };
  await updateScenario(ready);
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await expect(card.getByText("Ready", { exact: true })).toBeVisible();
  await capture("ready");
  await page.evaluate(() =>
    window.desktop.saveSetup({
      agents: { claude: true, codex: true, agy: false, copilot: false, opencode: true, pi: true },
    }),
  );
  const optional = {
    ...ready,
    checkout: "absent",
    facts: {
      ...ready.facts,
      agents: [
        { id: "claude", state: "ready", signIn: "unknown" },
        { id: "codex", state: "ready", signIn: "unknown" },
        { id: "opencode", state: "missing" },
        { id: "pi", state: "missing" },
      ],
    },
  };
  await updateScenario(optional);
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await expect(card.getByText("Ready", { exact: true })).toBeVisible();
  await expect(card.getByText("Not checked out", { exact: true })).toHaveCount(0);
  assert.ok(
    (
      await card
        .getByText("Not found", { exact: true })
        .evaluateAll((els) =>
          els.map((el) => el.closest(".host-status").classList.contains("host-neutral")),
        )
    ).every(Boolean),
  );
  await capture("ready-optional-agents");
  await expect(card.getByRole("button", { name: "Clone here", exact: true })).toHaveCount(0);
  await updateScenario({ ...optional, checkout: "clean" });
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await card.getByText("Host facts", { exact: true }).click();
  await expect(card.locator(".host-details .host-checkouts li")).toContainText("shell-fixture ·");
  await capture("1259/ready-host-facts");
  await updateScenario({ ...optional, origin: "origin-host-key" });
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await expect(card.getByRole("button", { name: "Trust host key…", exact: true })).toBeEnabled();
  await expect(card.getByRole("button", { name: "Check capabilities", exact: true })).toBeEnabled();
  await capture("origin-host-key");
  const beforeTrust = (await readFile(calls, "utf8")).trim().split("\n").length;
  const observation = () =>
    page.evaluate(
      async () => (await window.desktop.setupState()).settings.registeredHosts[0].observation,
    );
  const checkoutState = async () =>
    (await observation()).preflight.repositories[0].checkout.checkout.state;
  const { checkedAt } = await observation();
  assert.equal(await checkoutState(), "absent");
  await card.getByRole("button", { name: "Trust host key…", exact: true }).click();
  const terminal = card.getByRole("region", { name: "Origin host key terminal", exact: true });
  await expectOriginPrompt(terminal);
  await expect(terminal.getByRole("button", { name: "Stop", exact: true })).toBeEnabled();
  await expect(page.getByRole("region", { name: "Settings", exact: true })).toBeVisible();
  await expect(page.locator(".terminal-tile[data-kind='shell']")).toHaveCount(0);
  await page.keyboard.press("Escape");
  const stop = await confirmationPage(app, "Stop the install?");
  await stop.getByRole("button", { name: "Keep open", exact: true }).click();
  await captureHosts(app, page, "1260/origin-trust", card.locator(".host-checks"));
  const beforeAnswer = (await readFile(calls, "utf8"))
    .trim()
    .split("\n")
    .slice(beforeTrust)
    .map((line) => JSON.parse(line).message);
  assert.equal(
    beforeAnswer.some(({ operation, type }) =>
      ["origin", "repository", "origin-answer"].includes(operation ?? type),
    ),
    false,
  );
  await updateScenario({ ...optional, origin: "origin-host-key", checkout: "clean" });
  await terminal.locator(".xterm-helper-textarea").focus();
  await page.keyboard.type("yes");
  await page.keyboard.press("Enter");
  await expect(terminal).toHaveCount(0);
  await expect(card.getByText("SSH ✓", { exact: true })).toBeVisible();
  await expect(card.getByText(/exit code 1/u)).toHaveCount(0);
  // Origin success is published before the separate checkout probe finishes.
  await expect.poll(checkoutState).toBe("clean");
  assert.equal((await observation()).checkedAt, checkedAt);
  const trustChecks = (await readFile(calls, "utf8"))
    .trim()
    .split("\n")
    .slice(beforeTrust)
    .map((line) => JSON.parse(line))
    .filter(({ message }) => message.type === "manage")
    .map(({ message }) => message.operation)
    .filter((operation) => operation !== "list-worktrees");
  assert.deepEqual(trustChecks, ["origin", "repository"]);
  await captureHosts(app, page, "1260/origin-reachable", card.locator(".host-checks"));
  await updateScenario(ready);
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await expect(card.getByText("Ready", { exact: true })).toBeVisible();
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/settings.html")
      .setContentSize(960, 960),
  );
  const dimensions = await card
    .locator(".host-check-row")
    .evaluateAll((rows) =>
      rows.map((row) => ({ width: row.clientWidth, scroll: row.scrollWidth })),
    );
  assert.ok(dimensions.every((row) => row.scroll <= row.width + 1));
  await assertAccessible(page);
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/settings.html")
      .setContentSize(1280, 1200),
  );
  const recorded = (await readFile(calls, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(
    recorded.some(
      ({ message }) =>
        message.operation === "origin" && message.origin === "git@forge.test:team/project.git",
    ),
  );
});

test("Hosts creates missing folders and reports enrollment and artifact failures", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, card, catalog, compressed, capture, updateScenario } =
    await hostsFixture(context);
  await card.getByText("Host facts", { exact: true }).click();
  const check = card.getByRole("button", { name: "Check capabilities", exact: true });
  const refresh = card.getByRole("button", { name: "Refresh facts", exact: true });
  await expect(check).toBeEnabled();
  await expect(refresh).toBeEnabled();
  await card.getByRole("button", { name: "Change folder", exact: true }).click();
  await card.getByLabel("Code folder", { exact: true }).fill("~/new-code");
  const releaseHostsView = await holdHostsView(app);
  const save = card.getByRole("button", { name: "Save", exact: true });
  try {
    await save.click();
    await expect(save).toHaveCount(0);
    await expect(
      card.locator(".host-meta").getByText("/remote/account/foom", { exact: true }),
    ).toBeVisible();
    await expect(check).toBeDisabled();
    await expect(refresh).toBeDisabled();
  } finally {
    await releaseHostsView();
  }
  // Save can finish before the subscribed card receives the new registered folder.
  await expect(
    card.locator(".host-meta").getByText("/remote/account/new-code", { exact: true }),
  ).toBeVisible();
  await expect(check).toBeEnabled();
  await expect(refresh).toBeEnabled();
  await card.getByText("Host facts", { exact: true }).click();
  await updateScenario({ facts: { folder: { state: "fail", reason: "folder-missing" } } });
  await check.click();
  await expect(card.getByRole("button", { name: "Create", exact: true })).toBeEnabled();
  await capture("missing-folder");
  await updateScenario({});
  await card.getByRole("button", { name: "Create", exact: true }).click();
  await expect(card.getByText("Pass · Valid", { exact: true })).toBeVisible();
  for (const [host, text, enrolled] of [
    ["offline-cloud", "Host unreachable", true],
    ["version-cloud", "Host version mismatch", true],
    ["invalid-cloud", "Invalid host reply", false],
    ["provider-cloud", "Agent configuration unavailable", false],
    ["configuration-cloud", "Agent configuration changed", false],
    ["cancelled-cloud", "Host check cancelled", false],
  ]) {
    await page.getByRole("button", { name: "Add host", exact: true }).click();
    await page.getByLabel("SSH host", { exact: true }).fill(host);
    await page.getByRole("button", { name: "Add host", exact: true }).click();
    await expect(page.getByText(text, { exact: true }).first()).toBeVisible();
    if (enrolled) {
      const added = page.getByRole("region", { name: host, exact: true });
      await expect(added.getByRole("button", { name: "Remove", exact: true })).toBeEnabled();
      await added.getByRole("button", { name: "Remove", exact: true }).click();
      await expect(added).toHaveCount(0);
    } else await page.getByRole("button", { name: "Cancel", exact: true }).click();
  }
  const artifactPath = path.join(catalog, "foom-host.gz");
  await rm(artifactPath);
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await expect(
    card
      .locator(".host-check-row")
      .filter({ hasText: "Remote daemon" })
      .getByText("Unavailable in this build", { exact: true }),
  ).toBeVisible();
  await expect(card.getByText("Pass · Host key trusted", { exact: true })).toBeVisible();
  await capture("missing-build-support");
  await writeFile(artifactPath, compressed);
  await updateScenario({});
});

test("Recorded host requirements are inert, editable and clearable in Settings", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, card, navigation, updateScenario } = await hostsFixture(context);
  await updateScenario({
    origin: "origin-host-key",
    facts: {
      tools: [{ id: "git", state: "ready", signIn: "unknown" }],
      agents: [
        { id: "claude", state: "ready" },
        { id: "codex", state: "ready", signIn: "signed-in", codexApprovals: "may-prompt" },
      ],
    },
  });
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  const advisory = card.getByText("Codex may prompt for approval", { exact: true });
  await expect(advisory).toBeVisible();
  const gitAccess = card.locator(".host-check-row").filter({ hasText: "forge.test" });
  await expect(gitAccess).toContainText("SSH · Origin SSH host key is not trusted");
  await expect(gitAccess.getByRole("button", { name: "Trust host key…" })).toBeEnabled();
  for (const mode of ["light", "dark"]) {
    await selectTheme(page, mode);
    const attentionColor = await advisory.evaluate((element) => {
      const sample = document.createElement("span");
      sample.style.color = "var(--attention-ink)";
      element.append(sample);
      try {
        return getComputedStyle(sample).color;
      } finally {
        sample.remove();
      }
    });
    await expect(advisory).toHaveCSS("color", attentionColor);
  }

  // Bind the same main-owned recorder that the setup run uses. This fixture
  // represents the authenticated endpoint without launching a real agent.
  const repository = await page.evaluate(
    async () => (await window.desktop.workspace()).repositories[0].path,
  );
  const markdown = [
    "## System packages (Debian/Ubuntu)",
    "build-essential python3 xvfb libgtk-3-0 libnss3 libgbm1",
    "",
    "## Toolchain",
    "- Node 24 with Corepack",
    "- Run Electron tests under Xvfb",
  ].join("\n");
  await app.evaluate(
    async ({ app }, { repository, markdown }) => {
      const load = process
        .getBuiltinModule("node:module")
        .createRequire(app.getAppPath() + "/package.json");
      const { RepositoryRequirementsStore } = load("./build/main/setup/repository-requirements.js");
      const profile = app.getPath("userData");
      const saved = JSON.parse(
        await process
          .getBuiltinModule("node:fs/promises")
          .readFile(profile + "/worktrees.json", "utf8"),
      );
      const id = saved.registrations.find((entry) => entry.path === repository).id;
      const store = new RepositoryRequirementsStore(profile, (path) => {
        if (path !== repository) throw new Error("Unknown fixture repository");
        return id;
      });
      const run = await store.forRun({
        id: "fixture-run",
        repositories: [repository],
        agent: "Codex",
        host: "fixture-cloud",
        record: true,
        signal: new AbortController().signal,
      });
      await run.write({ runId: "fixture-run", repository, markdown });
    },
    { repository, markdown },
  );

  await navigation.getByRole("button", { name: "Repositories", exact: true }).click();
  const requirements = page.locator(".repository-requirements-card");
  await requirements.locator("summary").click();
  await expect(requirements.getByText(/Recorded by Codex on fixture-cloud/)).toBeVisible();
  await expect(requirements.locator("pre")).toHaveText(markdown);
  await requirements.getByRole("button", { name: "Edit", exact: true }).click();
  const editor = requirements.getByRole("textbox", { name: "Host requirements Markdown" });
  await expect(editor).toHaveValue(markdown);
  const edited = markdown + "\n- Use the fixture login shell";
  await editor.fill(edited);
  await requirements.getByRole("button", { name: "Save", exact: true }).click();
  await expect(requirements.getByText(/edited by you/)).toBeVisible();
  await expect(requirements.locator("pre")).toHaveText(edited);
  await assertAccessible(page);
  await captureHosts(app, page, "1264/recorded-requirements", requirements);
  await requirements.getByRole("button", { name: "Edit", exact: true }).click();
  await editor.fill('<a href="https://example.invalid">Inert HTML</a>');
  await requirements.getByRole("button", { name: "Save", exact: true }).click();
  await expect(requirements.locator("pre")).toHaveText(
    '<a href="https://example.invalid">Inert HTML</a>',
  );
  await expect(requirements.getByRole("link")).toHaveCount(0);
  await requirements.getByRole("button", { name: "Clear", exact: true }).click();
  await expect(requirements.getByText("No recorded requirements")).toBeVisible();
  await expect(
    page.evaluate(
      (repository) => window.desktop.repositoryRequirements({ action: "read", repository }),
      repository,
    ),
  ).resolves.toBeNull();
});

async function holdHostsView(app) {
  await app.evaluate(({ app }) => {
    const load = process
      .getBuiltinModule("node:module")
      .createRequire(app.getAppPath() + "/package.json");
    const { Hosts } = load("./build/main/setup/hosts.js");
    const gate = Promise.withResolvers();
    const prepareView = Hosts.prototype.prepareView;
    globalThis.releaseFixtureHostsView = () => {
      Hosts.prototype.prepareView = prepareView;
      gate.resolve();
    };
    Hosts.prototype.prepareView = async function (...args) {
      await gate.promise;
      return prepareView.apply(this, args);
    };
  });
  return () => app.evaluate(() => globalThis.releaseFixtureHostsView());
}

async function waitForHeldGitInspection(calls) {
  await expect
    .poll(async () =>
      (await readFile(calls, "utf8"))
        .trim()
        .split("\n")
        .some((line) => {
          const { message, phase } = JSON.parse(line);
          return (
            phase === "held" && message.target?.kind === "tool" && message.target.tool === "git"
          );
        }),
    )
    .toBe(true);
}

test("Repositories lists existing checkouts and opens fixed repair recipes without exposing remote output", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const {
    app,
    board,
    page: initialPage,
    calls,
    recipeCalls,
    capture,
    updateScenario,
  } = await hostsFixture(context);
  let page = initialPage;
  const card = () => page.getByRole("region", { name: "fixture-cloud", exact: true });
  const navigation = () => page.getByRole("navigation", { name: "Settings sections" });
  await card().getByRole("button", { name: "Change folder", exact: true }).click();
  await card().getByLabel("Code folder", { exact: true }).fill("~/new-code");
  await card().getByRole("button", { name: "Save", exact: true }).click();
  await expect(
    card().getByRole("button", { name: "Check capabilities", exact: true }),
  ).toBeEnabled();
  await navigation().getByRole("button", { name: "Repositories", exact: true }).click();
  await expect(page.getByRole("region", { name: "Local", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Clone here", exact: true })).toHaveCount(0);
  await expect(page.getByText("Not checked out", { exact: true })).toHaveCount(0);
  await updateScenario({ checkout: "clean" });
  await page.getByRole("button", { name: "Refresh locations", exact: true }).click();
  await expect(
    page
      .getByRole("region", { name: "fixture-cloud", exact: true })
      .getByRole("button", { name: "Copy checkout path", exact: true }),
  ).toBeVisible();
  await capture("repositories-per-host");
  await assertAccessible(page);
  await navigation().getByRole("button", { name: "Hosts", exact: true }).click();
  await card().getByRole("button", { name: "Check capabilities", exact: true }).click();
  await expect(card().getByRole("button", { name: "Install git", exact: true })).toBeEnabled();
  const beforeInstall = (await readFile(calls, "utf8")).trim().split("\n").length;
  const lastChecked = await page.evaluate(
    async () =>
      (await window.desktop.setupState()).settings.registeredHosts[0].observation.checkedAt,
  );
  await card().getByRole("button", { name: "Install git", exact: true }).click();
  await expect
    .poll(
      async () => (await readFile(recipeCalls, "utf8")).trim().split("\n").filter(Boolean).length,
    )
    .toBe(2);
  const installScreen = card()
    .getByRole("region", { name: "Install terminal" })
    .locator(".xterm-screen");
  // xterm pauses painting when the terminal is below the Settings viewport.
  await installScreen.scrollIntoViewIfNeeded();
  await expect(installScreen).toBeInViewport();
  await expect(installScreen).toContainText("FIXTURE_RECIPE_COMPLETE");
  await capture("fix-install-tile");
  const installed = {
    recipeExit: 0,
    facts: {
      tools: [
        { id: "git", state: "ready", signIn: "unknown" },
        { id: "gh", state: "ready", signIn: "signed-out" },
      ],
    },
  };
  await updateScenario({ ...installed, hold: "inspect" });
  await expect(
    card().getByRole("region", { name: "Install terminal" }).getByRole("status"),
  ).toHaveText("Done");
  await waitForHeldGitInspection(calls);
  const gitRow = () =>
    card()
      .locator(".host-check-row")
      .filter({ has: page.getByRole("button", { name: "Reload git", exact: true }) });
  await expect(gitRow()).toContainText("Checking…");
  await expect(gitRow().getByRole("button", { name: "Install git", exact: true })).toBeDisabled();
  await closeSettingsScreen(page);
  page = await openSettingsScreen(board, "hosts");
  await expect(card()).toBeVisible();
  // The pending Git result leaves the card open. Once Git is ready, the card
  // collapses, so wait for its Expand button before checking the row.
  await updateScenario(installed);
  await card().getByRole("button", { name: "Expand fixture-cloud", exact: true }).click();
  await expect(gitRow()).toContainText("Pass · Installed");
  await expect(gitRow().getByRole("button", { name: "Install git", exact: true })).toHaveCount(0);
  const installChecks = (await readFile(calls, "utf8"))
    .trim()
    .split("\n")
    .slice(beforeInstall)
    .map((line) => JSON.parse(line))
    .filter(({ message, phase }) => message.type === "manage" && !phase)
    .map(({ message }) => message);
  assert.deepEqual(
    installChecks
      .filter(({ operation }) => operation === "inspect")
      .map(({ target }) => target ?? null),
    [null, { kind: "tool", tool: "git" }],
  );
  assert.equal(
    installChecks.some(({ operation }) => ["origin", "repository"].includes(operation)),
    false,
  );
  assert.equal(
    await page.evaluate(
      async () =>
        (await window.desktop.setupState()).settings.registeredHosts[0].observation.checkedAt,
    ),
    lastChecked,
  );
  await expect(card().getByRole("button", { name: "Sign in gh", exact: true })).toBeEnabled();
  await card().getByRole("button", { name: "Sign in gh", exact: true }).click();
  await expect
    .poll(
      async () => (await readFile(recipeCalls, "utf8")).trim().split("\n").filter(Boolean).length,
    )
    .toBe(4);
  assert.deepEqual(
    (await readFile(recipeCalls, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
    [
      ["/usr/bin/sudo", "/usr/bin/apt-get", "update"],
      ["/usr/bin/sudo", "/usr/bin/apt-get", "install", "-y", "git"],
      [
        "gh",
        "auth",
        "login",
        "--web",
        "--expiring",
        "--hostname",
        "github.com",
        "--git-protocol",
        "https",
        "--skip-ssh-key",
        "--scopes",
        "workflow",
      ],
      ["gh", "auth", "setup-git", "--hostname", "github.com"],
    ],
  );
  await expect(page.getByRole("region", { name: "Settings", exact: true })).toBeVisible();
  await expect(page.locator(".terminal-tile[data-kind='shell']")).toHaveCount(0);
  await page
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("button", { name: "Hosts", exact: true })
    .click();
  await expect(card()).toBeVisible();
  const expandSignedIn = card().getByRole("button", { name: "Expand fixture-cloud", exact: true });
  if (await expandSignedIn.count()) await expandSignedIn.click();
  await expect(card().getByRole("button", { name: "Remove", exact: true })).toBeEnabled();
  await card().getByRole("button", { name: "Remove", exact: true }).click();
  const removeRecipes = await confirmationPage(app, "Remove host and forget sessions?");
  await removeRecipes.getByRole("button", { name: "Remove and forget", exact: true }).click();
  await expect(card()).toHaveCount(0);
  await expect(page.getByText("No hosts", { exact: true })).toBeVisible();
  await assert.rejects(page.evaluate(() => window.desktop.saveSetup({ registeredHosts: [] })));
  await expect(page.getByText("RAW GIT SECRET", { exact: true })).toHaveCount(0);
  const recorded = (await readFile(calls, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(recorded.every(({ message }) => message.operation !== "clone"));
});

test("Hosts opens saved checks without SSH and keeps ready repositories compact", {
  skip: process.platform === "win32",
  timeout: deadline(30000),
}, async (context) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "hosts-saved-")));
  removeAfterApps(context, root);
  const bin = path.join(root, "bin");
  await mkdir(bin);
  const calls = path.join(root, "ssh-calls");
  await writeFile(calls, "");
  await writeFile(
    path.join(bin, "ssh"),
    `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(calls)}, 'ssh\\n'); process.exit(1);\n`,
    { mode: 0o700 },
  );
  const origins = [
    "git@GitHub.com:fixtures/one.git",
    "ssh://git@github.com:443/fixtures/two.git",
    "https://github.com/fixtures/three.git",
    "git@gitlab.com:fixtures/four.git",
    "git@gitlab.com:fixtures/five.git",
    "https://forge.test/fixtures/six.git",
  ];
  const endpoints = [
    { host: "github.com", protocol: "ssh", port: null },
    { host: "github.com", protocol: "ssh", port: 443 },
    { host: "github.com", protocol: "https", port: 443 },
    { host: "gitlab.com", protocol: "ssh", port: null },
    { host: "gitlab.com", protocol: "ssh", port: null },
    { host: "forge.test", protocol: "https", port: 443 },
  ];
  const repositories = [];
  for (const [index, origin] of origins.entries()) {
    const repository = path.join(root, `project-${index}`);
    await mkdir(repository);
    gitSync(["init", "-q", "-b", "main"], { cwd: repository });
    gitSync(["commit", "--allow-empty", "-qm", "fixture"], { cwd: repository });
    gitSync(["remote", "add", "origin", origin], { cwd: repository });
    repositories.push(repository);
  }
  await writeFile(
    path.join(root, "worktrees.json"),
    JSON.stringify({ version: 1, repositories, managed: [] }),
  );
  const facts = {
    codeFolder: "/remote/code",
    version: "0.1.0",
    sessions: 3,
    cores: 8,
    load: [0, 0, 0],
    memoryTotal: 8 * 1024 ** 3,
    memoryAvailable: 4 * 1024 ** 3,
    folder: { state: "pass" },
    requirements: { distro: "debian", libc: "supported", packageManager: "apt" },
    tools: [{ id: "git", state: "ready", signIn: "unknown" }],
    agents: [{ id: "claude", state: "ready", signIn: "signed-in" }],
  };
  const result = { ok: true, facts };
  const preflight = {
    ssh: { state: "pass" },
    platform: { state: "pass" },
    artifact: { state: "pass" },
    result,
    repositories: repositories.map((repository, index) => ({
      repository,
      origin: { state: "pass" },
      originEndpoint: endpoints[index],
      checkout: { ...result, checkout: { path: `/remote/project-${index}`, state: "clean" } },
    })),
  };
  await writeFile(
    path.join(root, "settings.json"),
    JSON.stringify({
      version: 1,
      settings: {
        setupComplete: true,
        checkForUpdates: false,
        restoreSessions: false,
        agents: { claude: true, codex: true, agy: true, copilot: true, opencode: true, pi: true },
        registeredHosts: [
          {
            host: "saved-fixture",
            codeFolder: facts.codeFolder,
            observation: {
              checkedAt: 1700000000000,
              preflight,
              foreignSessions: 2,
              foreignWorktrees: 4,
            },
          },
        ],
      },
    }),
  );
  const retiredSetup = path.join(root, "repository-setup");
  const retiredState = path.join(retiredSetup, "state.json");
  await mkdir(retiredSetup, { mode: 0o700 });
  const retiredContents = JSON.stringify({
    version: 1,
    approvals: [
      {
        repository: repositories[0],
        list: { requirements: [{ kind: "toolchain", tool: "node", version: "24.x" }] },
      },
    ],
    rows: [{ state: "needs-setup" }],
  });
  await writeFile(retiredState, retiredContents, { mode: 0o600 });
  const openSavedBoard = async () => {
    const app = await launchApp(context, {
      fixture: "restored",
      args: [`--user-data-dir=${root}`],
      env: { PATH: bin },
      trackSidebarReads: true,
    });
    const page = await boardPage(app);
    // Repository rows render after startup inventory, which can probe saved hosts.
    await expect(
      page.locator(".repository-row .tree-label").filter({ hasText: "project-0" }),
    ).toBeVisible();
    const settings = await openSettingsScreen(page, "hosts");
    await settleFixtureSidebar(app);
    return { app, page: settings, before: await readFile(calls, "utf8") };
  };
  const { app, page, before } = await openSavedBoard();
  const navigation = page.getByRole("navigation", { name: "Settings sections" });
  await navigation.getByRole("button", { name: "Hosts", exact: true }).click();
  const card = page.getByRole("region", { name: "saved-fixture", exact: true });
  await expect(card.getByText("Ready", { exact: true })).toBeVisible();
  const capture = (name) => captureHosts(app, page, `saved-${name}`);
  await expect(card.getByRole("button", { name: "Check capabilities", exact: true })).toBeHidden();
  const fits = await page
    .locator(".hosts-page")
    .evaluate((element) => element.getBoundingClientRect().bottom <= window.innerHeight);
  assert.equal(fits, true);
  await capture("collapsed");
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/settings.html")
      .setContentSize(1280, 800),
  );

  await card.getByRole("button", { name: "Expand saved-fixture", exact: true }).click();
  await expect(card.getByText("Last checked", { exact: false })).toBeVisible();
  await expect(card.getByText("Repository · project-0", { exact: true })).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Check capabilities", exact: true })).toBeEnabled();
  await assertHostColumns(card);
  await expect(page.getByRole("region", { name: "Repository setup" })).toHaveCount(0);
  await captureHosts(app, page, "1262/hosts");
  await capture("expanded");
  const rows = card.locator(".host-check-row").filter({ has: page.locator(".host-git-protocols") });
  await expect(rows.locator(".host-check-name")).toHaveText(["GitHub", "GitLab", "forge.test"]);
  await expect(rows.nth(0).locator(".host-git-protocols > span")).toHaveText(["SSH ✓", "HTTPS ✓"]);
  await expect(rows.nth(1).locator(".host-git-protocols > span")).toHaveText(["SSH ✓"]);
  await expect(rows.nth(2).locator(".host-git-protocols > span")).toHaveText(["HTTPS ✓"]);
  await expect(card.getByRole("button", { name: /^Git access/u })).toHaveCount(0);
  await expect(card.getByText(/^Repository ·/u)).toHaveCount(0);
  await assertHostColumns(card);
  for (const width of [900, 640]) {
    await app.evaluate(({ BrowserWindow }, width) => {
      const window = BrowserWindow.getAllWindows().find(
        (window) => window.webContents.getURL() === "app://bundle/settings.html",
      );
      window.setMinimumSize(600, 640);
      window.setContentSize(width, 1000);
    }, width);
    await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width);
    await assertHostColumns(card);
    await capture(`expanded-${width}`);
  }
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/settings.html")
      .setContentSize(1280, 800),
  );
  await card.getByText("Host facts", { exact: true }).click();
  await expect(card.getByText("Other profiles or untagged: 2", { exact: true })).toBeVisible();
  await expect(card.locator(".host-details .host-checkouts li")).toHaveCount(6);
  await expect(card.getByText("project-0 · /remote/project-0", { exact: true })).toBeVisible();
  await expect(card.getByText("/remote/project-0", { exact: true })).toHaveCount(1);
  await capture("inventory");
  await captureHosts(app, page, "1261/ready", card);
  await assertAccessible(page);
  assert.equal(await readFile(calls, "utf8"), before);
  await navigation.getByRole("button", { name: "General", exact: true }).click();
  await navigation.getByRole("button", { name: "Hosts", exact: true }).click();
  await expect(card.getByText("Ready", { exact: true })).toBeVisible();
  assert.equal(await readFile(calls, "utf8"), before);
  await quitAndWait(app, () => app.evaluate(({ app }) => app.quit()));
  gitSync(["remote", "set-url", "origin", "https://new.example/fixtures/one.git"], {
    cwd: repositories[0],
  });
  for (const [index, project] of [
    [3, "four"],
    [4, "five"],
  ]) {
    gitSync(["remote", "set-url", "origin", `ssh://git@gitlab.com:22/fixtures/${project}.git`], {
      cwd: repositories[index],
    });
  }
  const { page: reopened, before: reopenedBaseline } = await openSavedBoard();
  await reopened
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("button", { name: "Hosts", exact: true })
    .click();
  const reopenedCard = reopened.getByRole("region", { name: "saved-fixture", exact: true });
  await reopenedCard.getByRole("button", { name: "Expand saved-fixture", exact: true }).click();
  const changedOrigin = reopenedCard.locator(".host-check-row").filter({ hasText: "new.example" });
  await expect(changedOrigin.locator(".host-git-protocols > span")).toHaveText([
    "HTTPS · Not checked",
  ]);
  const explicitPort = reopenedCard.locator(".host-check-row").filter({ hasText: "GitLab" });
  await expect(explicitPort.locator(".host-git-protocols > span")).toHaveText([
    "SSH · Not checked",
  ]);
  assert.equal(await readFile(calls, "utf8"), reopenedBaseline);
  assert.equal(await readFile(retiredState, "utf8"), retiredContents);
});

test("Hosts reloads individual rows and actions never trigger full capability checks", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { board, app, page, card, calls, updateScenario } = await hostsFixture(context);
  const capabilityCalls = async () =>
    (await readFile(calls, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter(
        ({ message, phase }) =>
          // Sidebar checkout discovery is a separate read-only refresh after
          // registration changes. Keep every capability/row action in this count.
          message.type === "manage" &&
          !["list-worktrees", "repository"].includes(message.operation) &&
          !phase,
      )
      .map(({ message }) => message);
  const checkedAt = () =>
    page.evaluate(
      async () =>
        (await window.desktop.setupState()).settings.registeredHosts[0].observation.checkedAt,
    );
  // Enrollment notifies the sidebar asynchronously. Finish that independent
  // checkout read before measuring the requests caused by a row action.
  await board.evaluate(() => window.desktop.sidebarInventory());
  const timestamp = await checkedAt();
  let before = (await capabilityCalls()).length;
  await updateScenario({
    hold: "inspect",
    facts: {
      tools: [
        { id: "git", state: "ready", signIn: "unknown" },
        { id: "gh", state: "missing", signIn: "unknown" },
      ],
    },
  });
  const gitRow = card
    .locator(".host-check-row")
    .filter({ has: page.getByRole("button", { name: "Reload git", exact: true }) });
  await gitRow.hover();
  const reload = card.getByRole("button", { name: "Reload git", exact: true });
  await expect(reload).toHaveCSS("opacity", "1");
  await reload.click();
  await expect(gitRow).toContainText("Checking…");
  await expect(card.getByRole("button", { name: "Reload SSH", exact: true })).toBeEnabled();
  await expect(card.getByRole("button", { name: "Change folder", exact: true })).toBeEnabled();
  await captureHosts(app, page, "1061/row-reload-pending");
  await updateScenario({});
  await expect(gitRow).toContainText("Pass · Installed");
  const afterReload = (await capabilityCalls()).slice(before);
  assert.equal(afterReload.length, 1, JSON.stringify(afterReload));
  assert.deepEqual(afterReload[0].target, { kind: "tool", tool: "git" });
  // The fixture returned changed gh facts too. Its row must retain its prior result.
  await expect(card.getByRole("button", { name: "Sign in gh", exact: true })).toBeVisible();
  assert.equal(await checkedAt(), timestamp);
  await captureHosts(app, page, "1061/row-reload-complete");
  before = (await capabilityCalls()).length;
  await card.getByRole("button", { name: "Change folder", exact: true }).click();
  await card.getByLabel("Code folder", { exact: true }).fill("~/new-code");
  await card.getByRole("button", { name: "Save", exact: true }).click();
  await expect(card.getByRole("button", { name: "Check capabilities", exact: true })).toBeEnabled();
  assert.deepEqual(
    (await capabilityCalls()).slice(before).map(({ operation, target }) => ({ operation, target })),
    [{ operation: "inspect", target: { kind: "folder" } }],
  );
  await expect(card.getByText("Repository checkout", { exact: true })).toHaveCount(0);
  assert.equal(await checkedAt(), timestamp);
  // A row reload can reconcile a missing folder, then Create uses only its own reply.
  await updateScenario({ facts: { folder: { state: "fail", reason: "folder-missing" } } });
  await card.getByRole("button", { name: "Reload Code folder", exact: true }).click();
  await expect(card.getByRole("button", { name: "Create", exact: true })).toBeEnabled();
  await updateScenario({});
  before = (await capabilityCalls()).length;
  await card.getByRole("button", { name: "Create", exact: true }).click();
  await expect(card.getByText("Pass · Valid", { exact: true })).toBeVisible();
  assert.deepEqual(
    (await capabilityCalls()).slice(before).map(({ operation }) => operation),
    ["create-folder"],
  );
  assert.equal(await checkedAt(), timestamp);
  await expect(card.getByRole("button", { name: "Clone here", exact: true })).toHaveCount(0);
  // Finish the folder action's location reconciliation before measuring Refresh facts.
  await board.evaluate(() => window.desktop.sidebarInventory());
  await card.getByText("Host facts", { exact: true }).click();
  await updateScenario({ facts: { cores: 4 } });
  before = (await capabilityCalls()).length;
  await card.getByRole("button", { name: "Refresh facts", exact: true }).click();
  await expect(card.getByText("CPU cores", { exact: true }).locator("..")).toContainText("4");
  await expect(card.getByRole("button", { name: "Refresh facts", exact: true })).toBeEnabled();
  assert.deepEqual(
    (await capabilityCalls()).slice(before).map(({ operation, target }) => ({ operation, target })),
    [{ operation: "inspect", target: { kind: "facts" } }],
  );
  assert.equal(await checkedAt(), timestamp);
  await updateScenario({ factsFailure: "unreachable" });
  before = (await capabilityCalls()).length;
  await card.getByRole("button", { name: "Refresh facts", exact: true }).click();
  await expect(card.getByText("Host unreachable", { exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: "Refresh facts", exact: true })).toBeEnabled();
  assert.deepEqual(
    (await capabilityCalls()).slice(before).map(({ operation, target }) => ({ operation, target })),
    [{ operation: "inspect", target: { kind: "facts" } }],
  );
  assert.equal(await checkedAt(), timestamp);
  await expect(card.getByText("Pass · Host key trusted", { exact: true })).toBeVisible();
  await captureHosts(app, page, "1061/resource-refresh-failed");
  await assertAccessible(page);

  const failure = "Host daemon needs an update for host facts";
  const factsPanel = card.locator(".host-details");
  await updateScenario({ inspectFailure: "facts-unavailable", factsFailure: "facts-unavailable" });
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await expect(card.locator(".host-check-row").getByText(failure, { exact: true })).toBeVisible();
  await board.evaluate(() => window.desktop.sidebarInventory());
  const failedCheckTimestamp = await checkedAt();
  await expect(factsPanel.getByText(failure, { exact: true })).toHaveCount(0);
  before = (await capabilityCalls()).length;
  const refresh = factsPanel.getByRole("button", { name: "Refresh facts", exact: true });
  await refresh.click();
  await expect(refresh).toBeEnabled();
  // Sidebar inventory can finish concurrently. A full check requests agent details.
  const capabilityRequests = (await capabilityCalls())
    .slice(before)
    .filter(({ target, agentDetails }) => target || agentDetails);
  assert.deepEqual(
    capabilityRequests.map(({ operation, target }) => ({ operation, target })),
    [{ operation: "inspect", target: { kind: "facts" } }],
  );
  await expect(factsPanel.getByText(failure, { exact: true })).toBeVisible();
  assert.equal(await checkedAt(), failedCheckTimestamp);

  await updateScenario({ sshFailure: "changed" });
  await refresh.click();
  await expect(refresh).toBeEnabled();
  await expect(factsPanel.getByText("Host key changed", { exact: true })).toBeVisible();
  await expect(factsPanel.getByText(failure, { exact: true })).toHaveCount(0);
  await expect(page.getByText("Unable to update hosts", { exact: true })).toHaveCount(0);
  assert.equal(await checkedAt(), failedCheckTimestamp);

  await updateScenario({});
  await refresh.click();
  await expect(factsPanel.getByText("CPU cores", { exact: true })).toBeVisible();
  await expect(factsPanel.getByText(failure, { exact: true })).toHaveCount(0);
  await expect(card.locator(".host-check-row").getByText(failure, { exact: true })).toBeVisible();
});

test("Hosts preserves a rejected replacement folder and reports unrepresentable row reloads inline", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, card, updateScenario } = await hostsFixture(context);
  const registration = () =>
    page.evaluate(async () => (await window.desktop.setupState()).settings.registeredHosts[0]);
  const original = await registration();
  await card.getByRole("button", { name: "Change folder", exact: true }).click();
  await card.getByLabel("Code folder", { exact: true }).fill("~/refused");
  await card.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Code folder unavailable", { exact: true })).toBeVisible();
  assert.deepEqual(await registration(), original);
  const folderRow = card.locator(".host-check-row").filter({
    has: page.getByRole("button", { name: "Reload Code folder", exact: true }),
  });
  await expect(folderRow).toContainText("Pass · Valid");
  await captureHosts(app, page, "1061/rejected-folder-change");
  await updateScenario({ inspectFailure: "unreachable" });
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await expect(card.getByRole("button", { name: "Check capabilities", exact: true })).toBeEnabled();
  await expect(card.getByText("Host unreachable", { exact: true }).first()).toBeVisible();
  const failed = await registration();
  assert.equal(failed.observation.preflight.result.ok, false);
  await updateScenario({});
  await card.getByRole("button", { name: "Reload Code folder", exact: true }).click();
  await expect(folderRow).toContainText("Check capabilities required");
  await expect(page.getByText("Unable to reload host row", { exact: true })).toHaveCount(0);
  assert.deepEqual(await registration(), failed);
  await expect(card.getByRole("button", { name: "Reload SSH", exact: true })).toBeEnabled();
  await captureHosts(app, page, "1061/unrepresentable-row-reload");
  await assertAccessible(page);
});

test("Hosts replaces a transient folder reload with the newest folder reply", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, navigation, updateScenario } = await hostsFixture(context);
  await page.evaluate(async () => {
    await window.desktop.hosts({ action: "remove", host: "fixture-cloud" });
    await window.desktop.hosts({ action: "add", host: "fixture-cloud", codeFolder: "~/foom" });
  });
  await navigation.getByRole("button", { name: "General", exact: true }).click();
  await navigation.getByRole("button", { name: "Hosts", exact: true }).click();
  const card = page.getByRole("region", { name: "fixture-cloud", exact: true });
  await card.getByRole("button", { name: "Expand fixture-cloud", exact: true }).click();
  await card.getByRole("button", { name: "Reload Code folder", exact: true }).click();
  await expect(card.getByText("Pass · Valid", { exact: true })).toBeVisible();
  await updateScenario({ facts: { folder: { state: "fail", reason: "folder-missing" } } });
  await card.getByRole("button", { name: "Change folder", exact: true }).click();
  await card.getByLabel("Code folder", { exact: true }).fill("~/new");
  await card.getByRole("button", { name: "Save", exact: true }).click();
  await expect(card.getByRole("button", { name: "Create", exact: true })).toBeVisible();
  await expect(card.getByText("Code folder does not exist", { exact: true })).toBeVisible();
  await expect(card.getByText("Pass · Valid", { exact: true })).toHaveCount(0);
  const registration = await page.evaluate(
    async () => (await window.desktop.setupState()).settings.registeredHosts[0],
  );
  assert.equal(registration.observation, undefined);
  await captureHosts(app, page, "1061/transient-folder-latest-reply");
  await assertAccessible(page);
});

test("Hosts loads saved rows and retries only persistence after queued profile writes fail", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { board, app, page: initialPage, calls, updateScenario } = await hostsFixture(context);
  let page = initialPage;
  const card = () => page.getByRole("region", { name: "fixture-cloud", exact: true });
  const profile = await app.evaluate(({ app }) => app.getPath("userData"));
  const before = await page.evaluate(
    async () =>
      (await window.desktop.setupState()).settings.registeredHosts[0].observation.checkedAt,
  );
  await card().getByRole("button", { name: "Install git", exact: true }).click();
  await expect(card().getByRole("region", { name: "Install terminal" })).toBeVisible();
  const inspectCount = async () =>
    (await readFile(calls, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter(
        ({ message, phase }) =>
          !phase &&
          message.operation === "inspect" &&
          message.target?.kind === "tool" &&
          message.target.tool === "git",
      ).length;
  const initial = await inspectCount();
  try {
    await chmod(profile, 0o555);
    await updateScenario({ recipeExit: 0 });
    await expect(card().getByText("Unable to save", { exact: true })).toBeVisible();
    await closeSettingsScreen(page);
    for (let attempt = 0; attempt < 3; attempt++) {
      page = await openSettingsScreen(board, "hosts");
      if (await card().getByRole("button", { name: "Expand fixture-cloud", exact: true }).count())
        await card().getByRole("button", { name: "Expand fixture-cloud", exact: true }).click();
      await expect(card().getByText("Unable to save", { exact: true })).toBeVisible();
      await expect(page.getByText("Unable to load hosts", { exact: true })).toHaveCount(0);
      if (attempt === 0) await captureHosts(app, page, "1061/queued-save-failure");
      await closeSettingsScreen(page);
    }
    assert.equal(await inspectCount(), initial + 1);
  } finally {
    await chmod(profile, 0o700);
  }
  page = await openSettingsScreen(board, "hosts");
  await expect(
    card().getByRole("button", { name: "Check capabilities", exact: true }),
  ).toBeEnabled();
  await expect(card().getByText("Unable to save", { exact: true })).toHaveCount(0);
  assert.equal(await inspectCount(), initial + 1);
  assert.equal(
    await page.evaluate(
      async () =>
        (await window.desktop.setupState()).settings.registeredHosts[0].observation.checkedAt,
    ),
    before,
  );
  await assertAccessible(page);
});

test("Hosts merges recipe rows with two Hosts windows already open", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { board, app, page, card, calls, updateScenario } = await hostsFixture(context);
  await board.evaluate(() => window.desktop.appMenu.execute("new-window"));
  await expect
    .poll(() => app.windows().filter((window) => window.url() === "app://bundle/index.html").length)
    .toBe(2);
  const other = app
    .windows()
    .find((window) => window !== board && window.url() === "app://bundle/index.html");
  await expect(other.locator(".config-gear")).toBeVisible();
  const sharedSettings = await openSettingsScreen(other, "hosts");
  assert.equal(sharedSettings, page);
  const otherCard = sharedSettings.getByRole("region", { name: "fixture-cloud", exact: true });
  await expect(otherCard.getByRole("button", { name: "Install git", exact: true })).toBeVisible();
  await card.getByRole("button", { name: "Sign in gh", exact: true }).click();
  await expect
    .poll(() => page.evaluate(async () => (await window.desktop.workspace()).terminals.length))
    .toBe(1);
  await expect(card.getByRole("region", { name: "GitHub sign-in" })).toBeVisible();
  const ghId = await page.evaluate(async () => (await window.desktop.workspace()).terminals[0].id);
  const foreignActions = await other.evaluate(async (id) => {
    const rejected = [];
    for (const action of ["read", "copy", "open", "cancel"]) {
      try {
        await window.desktop.githubSignIn(id, action);
        rejected.push(false);
      } catch {
        rejected.push(true);
      }
    }
    return rejected;
  }, ghId);
  assert.deepEqual(foreignActions, [true, true, true, true]);
  assert.deepEqual(await app.evaluate(() => globalThis.githubDeviceUrls), []);
  const remainingCard = otherCard;
  await expect(
    remainingCard.getByRole("button", { name: "Install git", exact: true }),
  ).toBeEnabled();
  await remainingCard.getByRole("button", { name: "Install git", exact: true }).click();
  await expect
    .poll(() => page.evaluate(async () => (await window.desktop.workspace()).terminals.length))
    .toBe(2);
  const beforeList = (await readFile(calls, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter(
      ({ message, phase }) =>
        !phase &&
        message.operation === "inspect" &&
        message.target &&
        message.target.kind !== "platform",
    );
  assert.equal(beforeList.length, 0, "neither recipe remounted Hosts or refreshed queued rows");
  await expect(
    remainingCard.getByRole("region", { name: "Install terminal" }).locator(".xterm-screen"),
  ).toContainText("FIXTURE_RECIPE_COMPLETE");
  await updateScenario({ recipeExit: 0 });
  await expect
    .poll(
      async () =>
        (await readFile(calls, "utf8"))
          .split("\n")
          .filter((line) => line.includes('"target"') && !line.includes('"kind":"platform"'))
          .length,
    )
    .toBe(2);
  const targets = (await readFile(calls, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter(
      ({ message, phase }) =>
        !phase &&
        message.operation === "inspect" &&
        message.target &&
        message.target.kind !== "platform",
    )
    .map(({ message }) => message.target);
  assert.deepEqual(
    targets.sort((a, b) => a.kind.localeCompare(b.kind)),
    [
      { kind: "sign-in", tool: "gh" },
      { kind: "tool", tool: "git" },
    ],
  );
});

test("Hosts Attempt install requires an update for a compatible daemon without command echo", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { page, card, recipeCalls, updateScenario } = await hostsFixture(context);
  await updateScenario({ oldInstaller: true, compatibleBuild: true });
  await card.getByRole("button", { name: "Attempt install codex", exact: true }).click();
  await expect(
    page.getByText("Update the host before installing agents.", { exact: true }),
  ).toBeVisible();
  await expect(card.getByRole("region", { name: "Install terminal" })).toHaveCount(0);
  assert.equal(await readFile(recipeCalls, "utf8"), "");
});

test("Hosts Attempt install follows agent discovery across failed and successful fixture installs", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, card, recipeCalls, updateScenario } = await hostsFixture(context);
  const attempt = card.getByRole("button", { name: "Attempt install codex", exact: true });
  const row = card
    .locator(".host-check-row")
    .filter({ has: page.getByRole("button", { name: "Reload Codex", exact: true }) });
  const panel = card.getByRole("region", { name: "Install terminal" });
  await expect(row).toContainText("Not found");
  assert.equal(await readFile(recipeCalls, "utf8"), "");
  await captureHosts(app, page, "1036/not-found", card);
  await attempt.click();
  await expect(row).toContainText("Installing…");
  await expect(attempt).toBeDisabled();
  await expect(panel.locator(".xterm-screen")).toContainText(
    "CODEX_NON_INTERACTIVE=1 /bin/sh /fixture/install.sh",
  );
  await captureHosts(app, page, "1036/running", card);
  await updateScenario({ recipeExit: 0 });
  await expect(row).toContainText("Install failed");
  await expect(panel.locator(".xterm-screen")).toContainText("Fixture installer");
  await captureHosts(app, page, "1036/failed", card);
  await updateScenario({});
  await attempt.click();
  await expect(row).toContainText("Installing…");
  await expect(panel.getByRole("status")).toHaveText("Installing…");
  await updateScenario({
    recipeExit: 7,
    facts: {
      agents: [
        { id: "claude", state: "ready" },
        { id: "codex", state: "ready" },
      ],
    },
  });
  await expect(row).toContainText("Pass · Installed");
  await expect(attempt).toHaveCount(0);
  await captureHosts(app, page, "1036/pass", card);
  const step = [
    "foom-host",
    "--vendor-script",
    "https://chatgpt.com/codex/install.sh",
    "sh",
    JSON.stringify([{ name: "CODEX_NON_INTERACTIVE", value: "1" }]),
  ];
  assert.deepEqual(
    (await readFile(recipeCalls, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
    [step, step],
  );
});

test("Hosts embeds interactive installs, retains outcomes, and refreshes only the installed tool", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, card, calls, updateScenario } = await hostsFixture(context);
  await updateScenario({ recipeInteractive: true });
  const initial = (await readFile(calls, "utf8")).trim().split("\n").length;
  await card.getByRole("button", { name: "Install git", exact: true }).click();
  const terminal = card.getByRole("region", { name: "Install terminal" });
  await expect(terminal).toBeVisible();
  await expect(page.getByRole("region", { name: "Settings", exact: true })).toBeVisible();
  await expect(terminal.locator(".xterm-screen")).toContainText("[sudo] password:");
  await assertAccessible(page);
  await captureHosts(app, page, "1062/install-prompt");
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/settings.html")
      .setContentSize(900, 760),
  );
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(900);
  await captureHosts(app, page, "1062/install-narrow");
  const gitRow = card
    .locator(".host-check-row")
    .filter({ has: page.getByRole("button", { name: "Reload git", exact: true }) });
  const releaseHostsView = await holdHostsView(app);
  try {
    await terminal.locator(".xterm-helper-textarea").focus();
    await page.keyboard.type("fixture-password");
    await page.keyboard.press("Enter");
    await expect(terminal.getByRole("status")).toHaveText("Done");
    // This list queues behind the terminal's refresh. The live view is still held.
    const git = await page.evaluate(async () => {
      const reply = await window.desktop.hosts({ action: "list" });
      await new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      });
      return reply.hosts[0].observation.preflight.result.facts.tools.find(({ id }) => id === "git")
        .state;
    });
    assert.equal(git, "ready");
    await expect(gitRow).toContainText("Checking…");
    await expect(gitRow.getByRole("button", { name: "Install git", exact: true })).toBeDisabled();
  } finally {
    await releaseHostsView();
  }
  await expect(gitRow).toContainText("Pass · Installed");
  await expect(page.getByRole("region", { name: "Settings", exact: true })).toBeVisible();
  await captureHosts(app, page, "1062/install-done");
  const checks = (await readFile(calls, "utf8"))
    .trim()
    .split("\n")
    .slice(initial)
    .map((line) => JSON.parse(line))
    .filter(({ message, phase }) => !phase && message.operation === "inspect")
    .map(({ message }) => message.target ?? null);
  assert.deepEqual(checks, [null, { kind: "tool", tool: "git" }]);
  await terminal.getByRole("button", { name: "Dismiss" }).click();
  await expect(terminal).toHaveCount(0);
  const missingGit = {
    facts: { tools: [{ id: "git", state: "missing", signIn: "unknown" }] },
  };
  await updateScenario(missingGit);
  await card.getByRole("button", { name: "Reload git", exact: true }).click();
  await expect(card.getByRole("button", { name: "Install git", exact: true })).toBeEnabled();
  await card.getByRole("button", { name: "Install git", exact: true }).click();
  await expect(terminal.locator(".xterm-screen")).toContainText("FIXTURE_RECIPE_COMPLETE");
  await updateScenario({ ...missingGit, hold: "inspect", recipeExit: 23 });
  await expect(terminal.getByRole("status")).toHaveText("Failed · exit code 23");
  await waitForHeldGitInspection(calls);
  await expect(gitRow).toContainText("Checking…");
  await expect(gitRow.getByRole("button", { name: "Install git", exact: true })).toBeDisabled();
  await updateScenario(missingGit);
  await expect(gitRow).toContainText("Not found");
  await expect(gitRow.getByRole("button", { name: "Install git", exact: true })).toBeEnabled();
  await captureHosts(app, page, "1062/install-failed");
});

test("Hosts updates Git install availability before the capability snapshot arrives", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, card, updateScenario } = await hostsFixture(context);
  const install = card.getByRole("button", { name: "Install git", exact: true });
  const check = card.getByRole("button", { name: "Check capabilities", exact: true });
  const lastChecked = card.locator(".host-footer time");
  const gitRow = card.locator(".host-check-row").filter({
    has: page.getByRole("button", { name: "Reload git", exact: true }),
  });
  const githubSignIn = card.locator(".host-check-row").filter({
    has: page.getByRole("button", { name: "Reload gh sign-in", exact: true }),
  });
  await expect(install).toBeEnabled();
  await expect(githubSignIn).toContainText("Signed out");
  const previousCheckedAt = await lastChecked.getAttribute("datetime");
  const releaseHostsView = await holdHostsView(app);
  try {
    await updateScenario({
      facts: {
        requirements: { distro: "debian", libc: "supported", packageManager: "none" },
        tools: [
          { id: "git", state: "missing", signIn: "unknown" },
          { id: "gh", state: "ready", signIn: "signed-in" },
        ],
      },
    });
    await check.click();
    await expect(githubSignIn).toContainText("Pass · Signed in");
    await expect(check).toBeEnabled();
    await expect(gitRow).toContainText("Not found");
    await expect(install).toHaveCount(0);
    const checkedAt = await page.evaluate(async () => {
      const { hosts } = await window.desktop.hosts({ action: "list" });
      return new Date(hosts[0].observation.checkedAt).toISOString();
    });
    assert.notEqual(checkedAt, previousCheckedAt);
    await expect(lastChecked).toHaveAttribute("datetime", checkedAt);
  } finally {
    await releaseHostsView();
  }
  await updateScenario({});
  await check.click();
  await expect(install).toBeEnabled();
});

test("Hosts updates Git install availability when saving the capability check fails", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, card, updateScenario } = await hostsFixture(context);
  const profile = await app.evaluate(({ app }) => app.getPath("userData"));
  const install = card.getByRole("button", { name: "Install git", exact: true });
  const check = card.getByRole("button", { name: "Check capabilities", exact: true });
  const githubSignIn = card.locator(".host-check-row").filter({
    has: page.getByRole("button", { name: "Reload gh sign-in", exact: true }),
  });
  await expect(install).toBeEnabled();
  await expect(githubSignIn).toContainText("Signed out");
  const releaseHostsView = await holdHostsView(app);
  try {
    await updateScenario({
      facts: {
        requirements: { distro: "debian", libc: "supported", packageManager: "none" },
        tools: [
          { id: "git", state: "missing", signIn: "unknown" },
          { id: "gh", state: "ready", signIn: "signed-in" },
        ],
      },
    });
    await chmod(profile, 0o555);
    await check.click();
    await expect(githubSignIn).toContainText("Pass · Signed in");
    await expect(check).toBeEnabled();
    await expect(install).toHaveCount(0);
  } finally {
    try {
      await chmod(profile, 0o700);
    } finally {
      await releaseHostsView();
    }
  }
  await expect(page.getByText("Unable to update hosts", { exact: true })).toBeVisible();
  await expect(install).toHaveCount(0);
});

test("Hosts shows a changed key from a newer SSH reload while its snapshot is held", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, card, updateScenario } = await hostsFixture(context);
  const profile = await app.evaluate(({ app }) => app.getPath("userData"));
  const ssh = card.locator(".host-check-row").filter({
    has: page.getByRole("button", { name: "Reload SSH", exact: true }),
  });
  const releaseHostsView = await holdHostsView(app);
  try {
    await updateScenario({
      facts: { tools: [{ id: "git", state: "ready", signIn: "unknown" }] },
    });
    const git = card.locator(".host-check-row").filter({
      has: page.getByRole("button", { name: "Reload git", exact: true }),
    });
    await git.getByRole("button", { name: "Reload git", exact: true }).click();
    await expect(git).toContainText("Pass · Installed");
    await expect(ssh.getByText("Pass · Host key trusted", { exact: true })).toBeVisible();

    await chmod(profile, 0o555);
    await updateScenario({ sshFailure: "changed" });
    await ssh.getByRole("button", { name: "Reload SSH", exact: true }).click();
    await expect(ssh.getByText("Host key changed", { exact: true })).toBeVisible();
    await expect(ssh.getByText("Pass · Host key trusted", { exact: true })).toHaveCount(0);
    await expect(page.getByText("Unable to update hosts", { exact: true })).toBeVisible();
  } finally {
    try {
      await chmod(profile, 0o700);
    } finally {
      await releaseHostsView();
    }
  }
});

test("Hosts clears a local tool reload failure only when its checklist changes", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, card, updateScenario } = await hostsFixture(context);
  const profile = await app.evaluate(({ app }) => app.getPath("userData"));
  const reload = card.getByRole("button", { name: "Reload git", exact: true });
  const git = card.locator(".host-check-row").filter({
    has: page.getByRole("button", { name: "Reload git", exact: true }),
  });
  const install = git.getByRole("button", { name: "Install git", exact: true });
  await expect(install).toBeEnabled();

  const releaseHostsView = await holdHostsView(app);
  try {
    await chmod(profile, 0o555);
    await reload.click();
    await expect(git.getByText("Unable to check", { exact: true })).toBeVisible();
    await expect(install).toBeDisabled();

    await chmod(profile, 0o700);
    const reloadGh = card.getByRole("button", { name: "Reload gh", exact: true });
    await reloadGh.click();
    await expect(reloadGh).toBeEnabled();
    await expect(git.getByText("Unable to check", { exact: true })).toBeVisible();
    await expect(install).toBeDisabled();

    await updateScenario({
      facts: { tools: [{ id: "gh", state: "ready", signIn: "signed-in" }] },
    });
    await card.getByRole("button", { name: "Reload gh sign-in", exact: true }).click();
    const signIn = card.locator(".host-check-row").filter({
      has: page.getByRole("button", { name: "Reload gh sign-in", exact: true }),
    });
    await expect(signIn).toContainText("Pass · Signed in");
    await expect(git).toContainText("Not found");
    await expect(install).toBeEnabled();
  } finally {
    try {
      await chmod(profile, 0o700);
    } finally {
      await releaseHostsView();
    }
  }
});

test("Hosts Git reload reply matches the subscribed recipes after a failed install inspection", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { page, updateScenario } = await hostsFixture(context);
  await updateScenario({ inspectFailure: "facts-unavailable" });
  const refused = await page.evaluate(() =>
    window.desktop.hosts({
      action: "recipe",
      host: "fixture-cloud",
      tool: "git",
      operation: "install",
    }),
  );
  assert.equal(refused.recipeFailure, "recipe-unavailable");

  await updateScenario({});
  const reply = await page.evaluate(() =>
    window.desktop.hosts({
      action: "reload",
      host: "fixture-cloud",
      target: { kind: "tool", tool: "git" },
    }),
  );
  assert.equal(reply.preflight?.result.ok, true);
  const snapshot = await page.evaluate(waitForHostsSnapshot, reply.viewRevision);
  assert.ok(snapshot.data.viewRevision >= reply.viewRevision);
  assert.deepEqual(reply.hosts[0].recipes, snapshot.data.hosts[0].recipes);
  assert.equal(reply.hosts[0].recipes.find((recipe) => recipe.tool === "git")?.install, true);
});

test("Hosts reports when an already-ready Git install cannot update the checklist", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, card, recipeCalls, updateScenario } = await hostsFixture(context);
  const install = card.getByRole("button", { name: "Install git", exact: true });
  const reload = page.getByRole("button", { name: "Reload git", exact: true });
  const gitRow = card.locator(".host-check-row").filter({ has: reload });
  await expect(install).toBeEnabled();
  const releaseHostsView = await holdHostsView(app);
  try {
    await updateScenario({ inspectFailure: "facts-unavailable" });
    const failed = await page.evaluate(async () => {
      const { hosts } = await window.desktop.hosts({ action: "progress" });
      const { host, codeFolder } = hosts[0];
      return window.desktop.hosts({ action: "preflight", host, codeFolder });
    });
    assert.equal(failed.preflight?.result.ok, false);
    await updateScenario({
      facts: { tools: [{ id: "git", state: "ready", signIn: "unknown" }] },
    });
    await install.click();
    await expect(page.getByText("Unable to update hosts", { exact: true })).toBeVisible();
    await expect(reload).toBeEnabled();
    assert.equal(await readFile(recipeCalls, "utf8"), "");
  } finally {
    await releaseHostsView();
  }
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await expect(gitRow).toContainText("Pass · Installed");
});

test("Hosts drops a queued ready Git save after a newer unsaved capabilities check", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, card, calls, recipeCalls, updateScenario } = await hostsFixture(context);
  const profile = await app.evaluate(({ app }) => app.getPath("userData"));
  const saved = () =>
    page.evaluate(
      async () => (await window.desktop.setupState()).settings.registeredHosts[0].observation,
    );
  const before = await saved();
  const install = card.getByRole("button", { name: "Install git", exact: true });
  await expect(install).toBeEnabled();
  try {
    await chmod(profile, 0o555);
    await updateScenario({
      facts: { tools: [{ id: "git", state: "ready", signIn: "unknown" }] },
    });
    await install.click();
    await expect(page.getByText("Unable to update hosts", { exact: true })).toBeVisible();
    assert.equal(await readFile(recipeCalls, "utf8"), "");

    await updateScenario({});
    const checked = await page.evaluate(async () => {
      const {
        hosts: [entry],
      } = await window.desktop.hosts({ action: "progress" });
      return window.desktop.hosts({
        action: "preflight",
        host: entry.host,
        codeFolder: entry.codeFolder,
      });
    });
    assert.equal(checked.preflightSaveFailed, true);
    assert.equal(
      checked.preflight.result.facts.tools.find(({ id }) => id === "git").state,
      "missing",
    );

    await chmod(profile, 0o700);
    const inspections = async () =>
      (await readFile(calls, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter(({ message }) => message.operation === "inspect").length;
    const previousInspections = await inspections();
    const listed = await page.evaluate(() => window.desktop.hosts({ action: "list" }));
    assert.equal(await inspections(), previousInspections);
    assert.deepEqual(listed.hosts[0].checklist, checked.hosts[0].checklist);
    assert.equal(listed.hosts[0].rowFailures, undefined);
    assert.deepEqual(await saved(), before);
  } finally {
    await chmod(profile, 0o700);
  }
});

test("Hosts does not repeat Git install after a rejected post-install list", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, card, recipeCalls, updateScenario } = await hostsFixture(context);
  const install = card.getByRole("button", { name: "Install git", exact: true });
  const reload = page.getByRole("button", { name: "Reload git", exact: true });
  const gitRow = card.locator(".host-check-row").filter({ has: reload });
  await install.click();
  const terminal = card.getByRole("region", { name: "Install terminal" });
  await expect(terminal.locator(".xterm-screen")).toContainText("FIXTURE_RECIPE_COMPLETE");
  const originalSteps = await readFile(recipeCalls, "utf8");
  assert.equal(originalSteps.trim().split("\n").length, 2);
  const releaseHostsView = await holdHostsView(app);
  try {
    await app.evaluate(({ app }) => {
      const load = process
        .getBuiltinModule("node:module")
        .createRequire(app.getAppPath() + "/package.json");
      const { Setup } = load("./build/main/setup/setup.js");
      const hosts = Setup.prototype.hosts;
      Setup.prototype.hosts = function (action) {
        if (action.action === "list") {
          Setup.prototype.hosts = hosts;
          return Promise.reject(new Error("Fixture post-install list rejection"));
        }
        return hosts.call(this, action);
      };
    });
    await updateScenario({
      recipeExit: 0,
      facts: { tools: [{ id: "git", state: "ready", signIn: "unknown" }] },
    });
    await expect(terminal.getByRole("status")).toHaveText("Done");
    await expect(page.getByText("Unable to refresh tool", { exact: true })).toBeVisible();
    const reply = await page.evaluate(async () => {
      await window.desktop.hosts({ action: "list" });
      return window.desktop.hosts({
        action: "recipe",
        host: "fixture-cloud",
        tool: "git",
        operation: "install",
      });
    });
    assert.equal(await readFile(recipeCalls, "utf8"), originalSteps);
    assert.equal(reply.recipeSession, undefined);
    assert.equal(reply.recipeFailure, undefined);
    await expect(install).toBeDisabled();
    await expect(reload).toBeEnabled();
    await expect(gitRow).not.toContainText("Checking…");
    await reload.click();
    await expect(gitRow).toContainText("Pass · Installed");
    await expect(install).toHaveCount(0);
    assert.equal(await readFile(recipeCalls, "utf8"), originalSteps);
  } finally {
    await releaseHostsView();
  }
  await expect(gitRow).toContainText("Pass · Installed");
});

test("A duplicate Git install refusal leaves the other Hosts window's saved result visible", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { board, app, page, card, recipeCalls, updateScenario } = await hostsFixture(context);
  await card.getByRole("button", { name: "Install git", exact: true }).click();
  const terminal = card.getByRole("region", { name: "Install terminal" });
  await expect(terminal.locator(".xterm-screen")).toContainText("FIXTURE_RECIPE_COMPLETE");
  const originalSteps = await readFile(recipeCalls, "utf8");
  await board.evaluate(() => window.desktop.appMenu.execute("new-window"));
  await expect
    .poll(() => app.windows().filter((window) => window.url() === "app://bundle/index.html").length)
    .toBe(2);
  const other = app
    .windows()
    .find((window) => window !== board && window.url() === "app://bundle/index.html");
  assert.ok(other);
  const sharedSettings = await openSettingsScreen(other, "hosts");
  assert.equal(sharedSettings, page);
  const otherCard = sharedSettings.getByRole("region", { name: "fixture-cloud", exact: true });
  await expect(otherCard.getByRole("button", { name: "Install git", exact: true })).toBeDisabled();
  await updateScenario({
    recipeExit: 0,
    facts: { tools: [{ id: "git", state: "ready", signIn: "unknown" }] },
  });
  await expect(terminal.getByRole("status")).toHaveText("Done");
  const gitRow = otherCard.locator(".host-check-row").filter({
    has: sharedSettings.getByRole("button", { name: "Reload git", exact: true }),
  });
  // The Install click pins this card open. Its saved checklist owns the row.
  await expect(otherCard.getByText("Ready", { exact: false })).toBeVisible();
  await expect(gitRow).toContainText("Pass · Installed");
  await expect(
    sharedSettings.getByText("Recipe unavailable for this host", { exact: true }),
  ).toHaveCount(0);
  assert.equal(await readFile(recipeCalls, "utf8"), originalSteps);
});

test("Hosts refuses a second Git install before a running recipe exits", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { page, card, calls, recipeCalls, updateScenario } = await hostsFixture(context);
  const install = card.getByRole("button", { name: "Install git", exact: true });
  await install.click();
  const terminal = card.getByRole("region", { name: "Install terminal" });
  await expect(terminal.locator(".xterm-screen")).toContainText("FIXTURE_RECIPE_COMPLETE");
  const originalSteps = await readFile(recipeCalls, "utf8");
  assert.equal(originalSteps.trim().split("\n").length, 2);
  const enabledWhileRunning = await install.isEnabled();
  await updateScenario({ hold: "recipe-inspect" });
  await page.evaluate(() => {
    globalThis.fixtureDuplicateGitInstall = window.desktop.hosts({
      action: "recipe",
      host: "fixture-cloud",
      tool: "git",
      operation: "install",
    });
    void globalThis.fixtureDuplicateGitInstall.then(() => {
      globalThis.fixtureDuplicateSettled = true;
    });
  });
  await expect
    .poll(
      async () =>
        (await page.evaluate(() => globalThis.fixtureDuplicateSettled === true)) ||
        (await readFile(calls, "utf8"))
          .trim()
          .split("\n")
          .some((line) => {
            const { message, phase } = JSON.parse(line);
            return phase === "held" && message.operation === "inspect" && !message.target;
          }),
    )
    .toBe(true);
  const exited = {
    recipeExit: 0,
    facts: { tools: [{ id: "git", state: "ready", signIn: "unknown" }] },
  };
  await updateScenario({ ...exited, hold: "recipe-inspect" });
  await expect(terminal.getByRole("status")).toHaveText("Done");
  await updateScenario(exited);
  const reply = await page.evaluate(() => globalThis.fixtureDuplicateGitInstall);
  assert.equal(await readFile(recipeCalls, "utf8"), originalSteps);
  assert.equal(reply.recipeFailure, "recipe-unavailable");
  assert.equal(enabledWhileRunning, false);
});

async function verifyGitReloadAfterSnapshotFailure(context, reopen) {
  const { board, app, page: initialPage, calls, updateScenario } = await hostsFixture(context);
  let page = initialPage;
  const card = () => page.getByRole("region", { name: "fixture-cloud", exact: true });
  const before = await page.evaluate(
    async () => (await window.desktop.hosts({ action: "list" })).viewRevision,
  );
  await card().getByRole("button", { name: "Install git", exact: true }).click();
  const terminal = card().getByRole("region", { name: "Install terminal" });
  await expect(terminal.locator(".xterm-screen")).toContainText("FIXTURE_RECIPE_COMPLETE");
  const installed = {
    facts: {
      tools: [
        { id: "git", state: "ready", signIn: "unknown" },
        { id: "gh", state: "ready", signIn: "signed-out" },
      ],
    },
  };
  await updateScenario({ ...installed, hold: "inspect", recipeExit: 0 });
  await expect(terminal.getByRole("status")).toHaveText("Done");
  await waitForHeldGitInspection(calls);
  const reload = () => card().getByRole("button", { name: "Reload git", exact: true });
  const gitRow = () =>
    card()
      .locator(".host-check-row")
      .filter({ has: page.getByRole("button", { name: "Reload git", exact: true }) });
  await expect(gitRow()).toContainText("Checking…");
  if (reopen) {
    await closeSettingsScreen(page);
    page = await openSettingsScreen(board, "hosts");
    await expect(gitRow()).toContainText("Not found");
    await expect(reload()).toBeDisabled();
  }
  await expect
    .poll(() =>
      app.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.webContents.getURL()),
    )
    .toBe(page.url());
  await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true);
  const disclosure = card().locator(".host-expand");
  // Set the explicit disclosure preference while the missing Git row still
  // keeps the reopened card expanded. A ready checklist can auto-collapse it.
  await expect(disclosure).toHaveAttribute("aria-expanded", "true");
  await disclosure.press("Space");
  await expect(disclosure).toHaveAttribute("aria-expanded", "false");
  await disclosure.press("Space");
  await expect(disclosure).toHaveAttribute("aria-expanded", "true");
  await app.evaluate(({ app }) => {
    const load = process
      .getBuiltinModule("node:module")
      .createRequire(app.getAppPath() + "/package.json");
    const { Hosts } = load("./build/main/setup/hosts.js");
    const prepareView = Hosts.prototype.prepareView;
    globalThis.restoreFixtureHostsView = () => {
      Hosts.prototype.prepareView = prepareView;
    };
    Hosts.prototype.prepareView = async () => {
      throw new Error("Fixture Hosts snapshot failure");
    };
    // The live view may already have started a successful read before the stub
    // was installed. Publish a new revision while the Git reply is still held.
    load("./build/main/data/view-changes.js").viewChanges.publish("hosts");
  });
  const loadError = page.getByText("Unable to load hosts", { exact: true });
  try {
    await expect(loadError).toBeVisible();
    await updateScenario(installed);
    const { git, revision } = await page.evaluate(async () => {
      const reply = await window.desktop.hosts({ action: "list" });
      const git = reply.hosts[0].observation.preflight.result.facts.tools.find(
        ({ id }) => id === "git",
      );
      return { git: git.state, revision: reply.viewRevision };
    });
    assert.equal(git, "ready");
    assert.ok(revision > before);
    await expect(loadError).toBeVisible();
  } finally {
    await app.evaluate(() => globalThis.restoreFixtureHostsView());
  }
  await expect(disclosure).toHaveAttribute("aria-expanded", "true");
  await expect(loadError).toBeVisible();
  await expect(reload()).toBeEnabled();
  await expect(gitRow()).not.toContainText("Checking…");
  await expect(gitRow().getByRole("button", { name: "Install git", exact: true })).toBeDisabled();
  await reload().click();
  await expect(loadError).toHaveCount(0);
  await expect(gitRow()).toContainText("Pass · Installed");
  await expect(card().getByRole("button", { name: "Install git", exact: true })).toHaveCount(0);
}

test(
  "Hosts can reload Git after its post-install snapshot fails",
  {
    skip: process.platform === "win32",
    timeout: deadline(60000),
  },
  (context) => verifyGitReloadAfterSnapshotFailure(context, false),
);

test(
  "Hosts can reload Git when the resumed snapshot fails",
  {
    skip: process.platform === "win32",
    timeout: deadline(60000),
  },
  (context) => verifyGitReloadAfterSnapshotFailure(context, true),
);

test("Hosts shows Add progress and fixed failures without a check output panel", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, updateScenario } = await hostsFixture(context);
  await page.getByRole("button", { name: "Add host", exact: true }).click();
  const add = page.locator(".host-add");
  await add.getByLabel("SSH host", { exact: true }).fill("offline-cloud");
  await add.getByRole("button", { name: "Add host", exact: true }).click();
  const offline = page.getByRole("region", { name: "offline-cloud", exact: true });
  const ssh = offline
    .locator(".host-check-row")
    .filter({ has: page.getByText("SSH", { exact: true }) });
  await expect(ssh.getByText("Host unreachable", { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Host check output" })).toHaveCount(0);
  await expect(page.getByText("RAW SSH SECRET", { exact: false })).toHaveCount(0);
  await captureHosts(app, page, "1259/unreachable-host");

  await page.getByRole("button", { name: "Add host", exact: true }).click();
  await add.getByLabel("SSH host", { exact: true }).fill("invalid-cloud");
  await add.getByRole("button", { name: "Add host", exact: true }).click();
  const error = add.getByRole("alert");
  await expect(error).toHaveText("×Invalid host reply");
  await expect(add.getByRole("region", { name: "Host check output" })).toHaveCount(0);
  await captureHosts(app, page, "1259/add-rejected");

  await updateScenario({ hold: "inspect" });
  await add.getByLabel("SSH host", { exact: true }).fill("other-cloud");
  await expect(error).toHaveCount(0);
  await add.getByRole("button", { name: "Add host", exact: true }).click();
  await expect(add.getByRole("status")).toHaveText("Checking host…");
  await expect(add.getByRole("region", { name: "Host check output" })).toHaveCount(0);
  await updateScenario({});
  await expect(page.getByRole("region", { name: "other-cloud", exact: true })).toBeVisible();
});

test("Settings recipe terminal copies its selection through the context menu", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, card, updateScenario } = await hostsFixture(context);
  await updateScenario({ recipeInteractive: true });
  await card.getByRole("button", { name: "Install git", exact: true }).click();
  const terminal = card.getByRole("region", { name: "Install terminal" });
  await expect(terminal.locator(".xterm-screen")).toContainText("[sudo] password:");
  assert.equal(await page.evaluate(() => typeof window.desktop.appMenu), "undefined");
  await app.evaluate(({ clipboard }) => clipboard.writeText("before recipe copy"));
  const openMenu = () => terminal.locator(".xterm-screen").click({ button: "right" });
  const copy = page.getByRole("menuitem", { name: "Copy", exact: true });
  await openMenu();
  await expect(copy).toBeDisabled();
  await page.getByRole("menuitem", { name: "Select all", exact: true }).click();
  await openMenu();
  await copy.click();
  await expect
    .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
    .toContain("[sudo] password:");
  if (process.platform === "linux") {
    await app.evaluate(({ clipboard }) => clipboard.writeText("before recipe shortcut copy"));
    await terminal.locator(".xterm-helper-textarea").focus();
    await app.evaluate(({ BrowserWindow }, url) => {
      const settings = BrowserWindow.getAllWindows().find(
        (window) => window.webContents.getURL() === url,
      );
      settings.focus();
      for (const type of ["keyDown", "keyUp"])
        settings.webContents.sendInputEvent({
          type,
          keyCode: "C",
          modifiers: ["control", "shift"],
        });
    }, page.url());
    await expect
      .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
      .toContain("[sudo] password:");
  }
  await terminal.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(terminal.getByRole("button", { name: "Dismiss", exact: true })).toBeVisible();
});

test("Hosts confirms stopping a running install before Settings closes and closes exited installs directly", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, board, page, card, calls, updateScenario } = await hostsFixture(context);
  const settings = page.getByRole("region", { name: "Settings", exact: true });
  const stop = () => confirmationPage(app, "Stop the install?");
  await updateScenario({ recipeInteractive: true });
  await card.getByRole("button", { name: "Install git", exact: true }).click();
  const terminal = card.getByRole("region", { name: "Install terminal" });
  await expect(terminal.locator(".xterm-screen")).toContainText("[sudo] password:");
  const id = await page.evaluate(
    async () => (await window.desktop.workspace()).terminals.at(-1).id,
  );
  for (const mode of ["light", "dark"]) {
    await selectTheme(page, mode);
    await page.keyboard.press("Escape");
    const dialog = await stop();
    await expect(dialog.getByRole("button", { name: "Keep open" })).toBeFocused();
    await dialog.screenshot({ path: evidencePath(`1062/stop-install-${mode}.png`) });
    await assertAccessible(dialog);
    await dialog.getByRole("button", { name: "Keep open" }).click();
    await expect(dialog.getByRole("alertdialog")).toHaveCount(0);
  }
  await expect(settings).toBeVisible();
  await expect(terminal.locator(".xterm-screen")).toContainText("[sudo] password:");
  assert.equal(
    await page.evaluate(
      async (id) =>
        (await window.desktop.workspace()).terminals.find((row) => row.id === id)?.exited === true,
      id,
    ),
    false,
  );
  // Settings-owned installs survive navigation to the selected machine in Agents.
  await page
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("button", { name: "Agents", exact: true })
    .click();
  await page.getByRole("tab", { name: "Machines", exact: true }).click();
  await page
    .getByRole("combobox", { name: "Machine", exact: true })
    .selectOption("host:fixture-cloud");
  const machineTerminal = page.getByRole("region", { name: "Install terminal", exact: true });
  await expect(machineTerminal.locator(".xterm-screen")).toContainText("[sudo] password:");
  await page.getByRole("tab", { name: "Global", exact: true }).click();
  await expect(machineTerminal).toHaveCount(0);
  await page.getByRole("tab", { name: "Machines", exact: true }).click();
  await expect(machineTerminal.locator(".xterm-screen")).toContainText("[sudo] password:");
  await page.keyboard.press("Escape");
  let dialog = await stop();
  await dialog.keyboard.press("Escape");
  await expect(dialog.getByRole("alertdialog")).toHaveCount(0);
  await expect(settings).toBeVisible();
  // The board can open its message board while the recipe stays in Settings.
  const sameSettings = await openSettingsScreen(board);
  assert.equal(sameSettings, page);
  await board.getByRole("button", { name: "Open message board", exact: true }).click();
  await expect(board.getByRole("region", { name: "Message board", exact: true })).toBeVisible();
  await expect(board.locator(`[data-drag-session="${id}"]`)).toHaveCount(0);
  await page.keyboard.press("Escape");
  dialog = await stop();
  await dialog.getByRole("button", { name: "Stop", exact: true }).click();
  await expect.poll(() => page.isClosed()).toBe(true);
  await expect.poll(() => dialog.isClosed()).toBe(true);
  await expect
    .poll(async () =>
      (await readFile(calls, "utf8"))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .some((entry) => entry.closed === id),
    )
    .toBe(true);
  await expect(board.locator(`[data-drag-session="${id}"]`)).toHaveCount(0);
  await expect(board.locator(".terminal-tile[data-kind='shell']")).toHaveCount(0);
  // Already-exited installs close immediately, without a stop dialog.
  const reopened = await openSettingsScreen(board, "hosts");
  const reopenedCard = reopened.getByRole("region", { name: "fixture-cloud", exact: true });
  await updateScenario({ recipeImmediateExit: true });
  await reopenedCard.getByRole("button", { name: "Install git", exact: true }).click();
  await expect(
    reopenedCard.getByRole("region", { name: "Install terminal" }).getByRole("status"),
  ).toHaveText("Done");
  await closeSettingsScreen(reopened);
  await expect.poll(() => dialog.isClosed()).toBe(true);
});

async function startInteractiveGitInstall(card, updateScenario) {
  await updateScenario({ recipeInteractive: true });
  await card.getByRole("button", { name: "Install git", exact: true }).click();
  await expect(
    card.getByRole("region", { name: "Install terminal" }).locator(".xterm-screen"),
  ).toContainText("[sudo] password:");
}

async function closeNativeSettings(app) {
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/settings.html")
      .close();
  });
  return confirmationPage(app, "Stop the install?");
}

test("confirmed Settings Stop completes after cancelling a queued quit", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, board, page, card, calls, updateScenario } = await hostsFixture(context);
  await startInteractiveGitInstall(card, updateScenario);
  const id = await page.evaluate(
    async () => (await window.desktop.workspace()).terminals.at(-1).id,
  );
  const stop = await closeNativeSettings(app);
  const stopButton = stop.getByRole("button", { name: "Stop", exact: true });
  await expect(stopButton).toBeEnabled();
  await app.evaluate(({ app }) => app.quit());
  await stopButton.click();
  const quit = await confirmationPage(app, "Quit with 1 terminal running?");
  await quit.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.poll(() => page.isClosed()).toBe(true);
  assert.equal(board.isClosed(), false);
  const recipeCalls = (await readFile(calls, "utf8")).trim().split("\n").map(JSON.parse);
  assert.ok(recipeCalls.some((entry) => entry.closed === id));
});

async function queueAlertVolumeEdit({ app, board, page, navigation }) {
  await navigation.getByRole("button", { name: "Sound", exact: true }).click();
  await app.evaluate(({ ipcMain }) => {
    const channel = "setup:edit-sound";
    const save = ipcMain._invokeHandlers.get(channel);
    const gate = Promise.withResolvers();
    globalThis.releaseSettingsSoundSave = gate.resolve;
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, ...args) => {
      const result = await save(event, ...args);
      if (args[0]?.alertVolume === 0) await gate.promise;
      return result;
    });
  });
  const alert = page.getByRole("slider", { name: "Alert volume", exact: true });
  await alert.press("Home");
  await expect(alert).toHaveValue("0");
  await alert.press("ArrowRight");
  await alert.press("ArrowRight");
  await expect(alert).toHaveValue("2");
  const savedAlertVolume = () =>
    board.evaluate(async () => (await window.desktop.setupState()).settings.sound.alertVolume);
  await expect.poll(savedAlertVolume).toBe(0);
  return { alert, savedAlertVolume };
}

test("keeping Settings open during an install preserves a queued sound edit", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const fixture = await hostsFixture(context);
  const { app, card, updateScenario } = fixture;
  await startInteractiveGitInstall(card, updateScenario);
  const { alert, savedAlertVolume } = await queueAlertVolumeEdit(fixture);
  const dialog = await closeNativeSettings(app);
  try {
    await app.evaluate(() => globalThis.releaseSettingsSoundSave());
    await expect.poll(savedAlertVolume).toBe(0.02);
  } finally {
    await dialog.getByRole("button", { name: "Keep open", exact: true }).click();
  }
  await expect(dialog.getByRole("alertdialog")).toHaveCount(0);
  await expect(alert).toHaveValue("2");
});

async function holdSettingsTeardown(app, action) {
  await app.evaluate(({ app }, action) => {
    const load = process
      .getBuiltinModule("node:module")
      .createRequire(app.getAppPath() + "/package.json");
    const gate = Promise.withResolvers();
    globalThis.releaseSettingsTeardown = gate.resolve;
    const hold = async () => {
      globalThis.settingsTeardownStarted = true;
      await gate.promise;
    };
    if (action === "Settings Stop") {
      const { TerminalHostClient } = load("./build/main/terminals/terminal-host-client.js");
      const stop = TerminalHostClient.prototype.stop;
      TerminalHostClient.prototype.stop = async function (id) {
        TerminalHostClient.prototype.stop = stop;
        await hold();
        return stop.call(this, id);
      };
    } else {
      const placement = load("./build/main/window/window-placement.js");
      const save = placement.savePlacements;
      placement.savePlacements = async (...args) => {
        if (args[2] === undefined) {
          placement.savePlacements = save;
          await hold();
        }
        return save(...args);
      };
    }
  }, action);
}

async function confirmSettingsExit(app, page, action, whileTearingDown) {
  const confirm = async () => {
    try {
      let dialog;
      if (action === "Settings Stop") dialog = await closeNativeSettings(app);
      else {
        await app.evaluate(({ app, BrowserWindow }, action) => {
          if (action === "app quit") app.quit();
          else
            BrowserWindow.getAllWindows()
              .find((window) => window.webContents.getURL() === "app://bundle/index.html")
              .close();
        }, action);
        dialog = await confirmationPage(app, /^Quit with /u);
      }
      await dialog
        .getByRole("button", {
          name: action === "Settings Stop" ? "Stop" : "Stop all and quit",
          exact: true,
        })
        .click();
      await expect.poll(() => app.evaluate(() => globalThis.settingsTeardownStarted)).toBe(true);
      await whileTearingDown();
      assert.equal(page.isClosed(), false);
    } finally {
      await app.evaluate(() => {
        globalThis.releaseSettingsSoundSave?.();
        globalThis.releaseSettingsTeardown();
      });
    }
  };
  if (action === "Settings Stop") {
    await confirm();
    await expect.poll(() => page.isClosed()).toBe(true);
  } else await quitAndWait(app, confirm);
}

for (const action of ["Settings Stop", "last board close", "app quit"]) {
  const skip =
    process.platform === "win32" ||
    (action === "last board close" && process.platform === "darwin");

  test(`${action} flushes queued Sound before teardown`, {
    skip,
    timeout: deadline(60000),
  }, async (context) => {
    const fixture = await hostsFixture(context);
    const { app, page, card, updateScenario } = fixture;
    await startInteractiveGitInstall(card, updateScenario);
    const { savedAlertVolume } = await queueAlertVolumeEdit(fixture);
    await holdSettingsTeardown(app, action);
    await confirmSettingsExit(app, page, action, async () => {
      await app.evaluate(() => globalThis.releaseSettingsSoundSave());
      await expect.poll(savedAlertVolume).toBe(0.02);
    });
  });

  test(`${action} cancels uncommitted host enrollment before teardown`, {
    skip,
    timeout: deadline(60000),
  }, async (context) => {
    const { app, board, page, card, calls, updateScenario } = await hostsFixture(context);
    await startInteractiveGitInstall(card, updateScenario);
    await app.evaluate(({ ipcMain }) => {
      const channel = "setup:hosts";
      const hosts = ipcMain._invokeHandlers.get(channel);
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, async (event, input) => {
        try {
          return await hosts(event, input);
        } finally {
          if (input?.action === "add" && input.host === "other-cloud")
            globalThis.settingsEnrollmentFinished = true;
        }
      });
    });
    await updateScenario({ recipeInteractive: true, hold: "inspect", holdHost: "other-cloud" });
    await page.getByRole("button", { name: "Add host", exact: true }).click();
    const add = page.locator(".host-add");
    await add.getByLabel("SSH host", { exact: true }).fill("other-cloud");
    await add.getByRole("button", { name: "Add host", exact: true }).click();
    await expect
      .poll(async () =>
        (await readFile(calls, "utf8"))
          .trim()
          .split("\n")
          .some((line) => {
            const call = JSON.parse(line);
            return call.host === "other-cloud" && call.phase === "held";
          }),
      )
      .toBe(true);
    await holdSettingsTeardown(app, action);
    await confirmSettingsExit(app, page, action, async () => {
      await updateScenario({ recipeInteractive: true });
      await expect.poll(() => app.evaluate(() => globalThis.settingsEnrollmentFinished)).toBe(true);
      assert.deepEqual(
        await board.evaluate(async () =>
          (await window.desktop.setupState()).settings.registeredHosts.map(({ host }) => host),
        ),
        ["fixture-cloud"],
      );
    });
  });
}

test("Hosts reports recipes that exit in the creation frame and refreshes their tool", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { page, card, calls, updateScenario } = await hostsFixture(context);
  await updateScenario({ recipeImmediateExit: true });
  await card.getByRole("button", { name: "Install git", exact: true }).click();
  const terminal = card.getByRole("region", { name: "Install terminal" });
  await expect(terminal.getByRole("status")).toHaveText("Done");
  await expect(
    card
      .locator(".host-check-row")
      .filter({ has: page.getByRole("button", { name: "Reload git", exact: true }) }),
  ).toContainText("Pass · Installed");
  await expect
    .poll(
      async () =>
        (await readFile(calls, "utf8"))
          .split("\n")
          .filter((line) => line.includes('"target":{"kind":"tool","tool":"git"}')).length,
    )
    .toBe(1);
  await expect(terminal.locator(".xterm-screen")).toContainText("FIXTURE_RECIPE_COMPLETE");
});

test("Agents scopes use saved host observations and Global enablement without checks on navigation", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { board, app, page, card, calls, updateScenario } = await hostsFixture(context);
  await updateScenario({
    facts: {
      agents: [
        {
          id: "claude",
          state: "ready",
          signIn: "signed-in",
          details: {
            path: "/usr/local/bin/claude",
            version: "2.3.1",
            capabilities: ["Hooks", "MCP", "Resume"],
          },
        },
        { id: "codex", state: "missing" },
      ],
    },
  });
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await expect(card.getByRole("button", { name: "Check capabilities", exact: true })).toBeEnabled();
  await expect(card.getByText("1 of 2 ready", { exact: true })).toBeVisible();
  // Join the sidebar invalidation from the explicit check before observing navigation.
  await board.evaluate(() => window.desktop.sidebarInventory());
  const before = (await readFile(calls, "utf8")).split("\n").filter(Boolean).length;
  await card.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page.getByRole("tab", { name: "Machines", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByRole("region", { name: "Claude Code", exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Global", exact: true }).click();
  await expect(page.getByRole("checkbox", { name: "Enable Codex", exact: true })).toBeChecked();
  const afterNavigation = (await readFile(calls, "utf8")).split("\n").filter(Boolean);
  if (afterNavigation.length !== before)
    context.diagnostic(
      JSON.stringify({
        navigationRequests: afterNavigation.slice(before).map((line) => JSON.parse(line)),
      }),
    );
  assert.equal(afterNavigation.length, before);
  await expect(page.locator(".agent-global-row")).toHaveCount(6);
  await expect(page.locator(".agent-global-row .agent-status")).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Machine", exact: true })).toHaveCount(0);
  await assertAccessible(page);
  await page.getByRole("checkbox", { name: "Enable Codex", exact: true }).uncheck();
  await page.getByRole("tab", { name: "Machines", exact: true }).click();
  await page
    .getByRole("combobox", { name: "Machine", exact: true })
    .selectOption("host:fixture-cloud");
  await expect(page.getByRole("region", { name: "Codex", exact: true })).toHaveCount(0);
  await page.getByRole("tab", { name: "Global", exact: true }).click();
  await page.getByRole("checkbox", { name: "Enable Codex", exact: true }).check();
  await page.getByRole("tab", { name: "Machines", exact: true }).click();
  await page.getByRole("combobox", { name: "Machine", exact: true }).selectOption("local");
  await expect(page.getByRole("region", { name: "Codex", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Re-check Codex", exact: true }).click();
  await expect(page.getByRole("button", { name: "Re-check Codex", exact: true })).toBeEnabled();
  assert.equal(
    await page.evaluate(() =>
      window.desktop.scanAgents(true, "unregistered-agent").then(
        () => false,
        () => true,
      ),
    ),
    true,
  );
  await page.getByRole("tab", { name: "Machines", exact: true }).click();
  await page
    .getByRole("combobox", { name: "Machine", exact: true })
    .selectOption("host:fixture-cloud");
  await page.getByRole("button", { name: "Re-check Claude Code", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Re-check Claude Code", exact: true }),
  ).toBeEnabled();
  const requests = (await readFile(calls, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const latest = requests.filter(({ message }) => message.operation === "inspect").at(-1);
  assert.deepEqual(latest.message.target, { kind: "sign-in", tool: "claude" });
  await updateScenario({ inspectFailure: "unreachable" });
  await page.getByRole("button", { name: "Re-check fixture-cloud", exact: true }).click();
  await expect(page.getByText(/Offline · Last checked/)).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Re-check Claude Code", exact: true }),
  ).toBeDisabled();
  await expect(page.getByRole("region", { name: "Claude Code", exact: true })).toContainText(
    "Signed in",
  );
  const folder = await page.evaluate(
    async () => (await window.desktop.setupState()).settings.registeredHosts[0].codeFolder,
  );
  await page.evaluate(() => window.desktop.hosts({ action: "remove", host: "fixture-cloud" }));
  // Replay the old machine request even if this window still holds its old snapshot.
  const beforeRemovedCheck = (await readFile(calls, "utf8")).split("\n").filter(Boolean).length;
  const refused = await page.evaluate(
    (codeFolder) =>
      window.desktop.hosts({ action: "preflight", host: "fixture-cloud", codeFolder }).then(
        () => false,
        () => true,
      ),
    folder,
  );
  assert.equal(refused, true);
  const dispatched = (await readFile(calls, "utf8"))
    .split("\n")
    .filter(Boolean)
    .slice(beforeRemovedCheck)
    .map((line) => JSON.parse(line));
  // A sidebar inspection already started before removal may still finish. It
  // does not request agentDetails; a full machine preflight always does.
  assert.deepEqual(
    dispatched.filter(
      ({ message }) =>
        message.operation === "inspect" && message.agentDetails === true && !message.target,
    ),
    [],
  );
  await updateScenario({});
  const draft = await page.evaluate(() =>
    window.desktop.hosts({
      action: "draft-preflight",
      host: "fixture-cloud",
      codeFolder: "~/foom",
    }),
  );
  assert.equal(draft.preflight.result.ok, true);
  assert.deepEqual(draft.hosts, []);
  assert.ok(app);
});

async function expectOriginPrompt(terminal) {
  const screen = terminal.locator(".xterm-screen");
  await screen.scrollIntoViewIfNeeded();
  await expect(screen).toBeInViewport();
  await expect(screen).toContainText("continue connecting");
}

test("Origin trust accepts input and can stop while a capability check is held", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { page, card, calls, updateScenario } = await hostsFixture(context);
  const failedOrigin = {
    origin: "origin-host-key",
    facts: { tools: [{ id: "git", state: "ready", signIn: "unknown" }] },
  };
  const messages = async () =>
    (await readFile(calls, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const check = card.getByRole("button", { name: "Check capabilities", exact: true });
  const terminal = card.getByRole("region", { name: "Origin host key terminal", exact: true });

  for (const action of ["answer", "stop"]) {
    await updateScenario(failedOrigin);
    await check.click();
    const trust = card.getByRole("button", { name: "Trust host key…", exact: true });
    await expect(trust).toBeEnabled();
    await expect(check).toBeEnabled();
    const deferredPrompt = { ...failedOrigin, deferOriginPrompt: true };
    await updateScenario(deferredPrompt);
    await trust.click();
    await expect(terminal).toHaveAttribute("aria-busy", "false");
    const id = await page.evaluate(async () => {
      const snapshot = await window.desktop.workspace();
      return snapshot.terminals.find((row) => row.recipe && !row.exited)?.id;
    });
    assert.ok(id);
    const offset = (await messages()).length;
    const during = async () => (await messages()).slice(offset);
    await updateScenario({ ...deferredPrompt, hold: "inspect" });
    await check.click();
    await expect
      .poll(async () =>
        (await during()).some(
          ({ message, phase }) =>
            phase === "held" && message.operation === "inspect" && message.agentDetails === true,
        ),
      )
      .toBe(true);
    // Release only the terminal data. The independent inspect reply remains held.
    await updateScenario({ ...failedOrigin, hold: "inspect" });
    await expectOriginPrompt(terminal);
    await expect(check).toBeDisabled();
    await expect(card.getByRole("button", { name: "Remove", exact: true })).toBeDisabled();
    await expect(card.getByRole("button", { name: "Reload SSH", exact: true })).toBeDisabled();
    const stop = terminal.getByRole("button", { name: "Stop", exact: true });
    await expect(stop).toBeEnabled();
    if (action === "answer") {
      const input = terminal.locator(".xterm-helper-textarea");
      await expect(input).toBeEnabled();
      await input.focus();
      await expect(input).toBeFocused();
      await page.keyboard.type("yes");
      await page.keyboard.press("Enter");
      await expect
        .poll(async () =>
          (await during())
            .map(({ message }) => message)
            .find(({ type }) => type === "origin-answer"),
        )
        .toEqual({ type: "origin-answer", answer: "yes" });
    } else {
      await stop.click();
      await expect
        .poll(async () => (await during()).some(({ closed }) => closed === id))
        .toBe(true);
    }
    await expect(check).toBeDisabled();
    await expect(terminal).toHaveCount(0);
    await updateScenario(failedOrigin);
    await expect(check).toBeEnabled();
  }
});

test("Origin trust stays off both boards and remains stoppable after host removal", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { board, app, page, card, navigation, calls, updateScenario } = await hostsFixture(context);
  await updateScenario({
    origin: "origin-host-key",
    facts: { tools: [{ id: "git", state: "ready", signIn: "unknown" }] },
  });
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await card.getByRole("button", { name: "Trust host key…", exact: true }).click();
  const terminal = page.getByRole("region", { name: "Origin host key terminal", exact: true });
  await expectOriginPrompt(terminal);
  const id = await page.evaluate(async () => {
    const snapshot = await window.desktop.workspace();
    return snapshot.terminals.find((row) => row.recipe && !row.exited)?.id;
  });
  assert.ok(id);
  await board.evaluate(() => window.desktop.appMenu.execute("new-window"));
  await expect
    .poll(() => app.windows().filter((window) => window.url() === "app://bundle/index.html").length)
    .toBe(2);
  const other = app
    .windows()
    .find((window) => window !== board && window.url() === "app://bundle/index.html");
  assert.ok(other);
  await expect(other.locator(".config-gear")).toBeVisible();
  const testBoardRoutes = (board) =>
    board.evaluate(async (id) => {
      const selected = await window.desktop.windows.select(id).then(
        () => true,
        () => false,
      );
      const views = await window.desktop.windows.snapshot();
      return { selected, reserved: views.some((view) => view.id === id) };
    }, id);
  await expect(board.locator(`[data-drag-session="${id}"]`)).toHaveCount(0);
  await expect(other.locator(`[data-drag-session="${id}"]`)).toHaveCount(0);
  assert.deepEqual(await testBoardRoutes(board), { selected: false, reserved: false });
  assert.deepEqual(await testBoardRoutes(other), { selected: false, reserved: false });

  // Leave Hosts so no terminal is attached. The other board still cannot claim it.
  await navigation.getByRole("button", { name: "General", exact: true }).click();
  await expect(terminal).toHaveCount(0);
  await page.evaluate((id) => window.desktop.detach(id), id);
  const otherWindow = await app.browserWindow(other);
  const otherWindowId = await otherWindow.evaluate((window) => window.id);
  await otherWindow.dispose();
  // Invoke the real handler with the other board's sender. This deliberate
  // denial stays out of the harness's check for accidental stale terminal IDs.
  assert.equal(
    await app.evaluate(
      async ({ BrowserWindow, ipcMain }, { id, otherWindowId }) => {
        const sender = BrowserWindow.fromId(otherWindowId).webContents;
        try {
          await ipcMain._invokeHandlers.get("terminal:attach")(
            { sender, senderFrame: sender.mainFrame },
            id,
          );
          return true;
        } catch (error) {
          if (error.message === "Unknown or foreign terminal ID") return false;
          throw error;
        }
      },
      { id, otherWindowId },
    ),
    false,
  );
  await page.evaluate(() => window.desktop.hosts({ action: "remove", host: "fixture-cloud" }));

  await navigation.getByRole("button", { name: "Hosts", exact: true }).click();
  await expect(card).toHaveCount(0);
  const removed = page.getByRole("region", { name: "Origin trust · fixture-cloud", exact: true });
  await expect(removed.getByText("fixture-cloud · Removed", { exact: true })).toBeVisible();
  await expectOriginPrompt(terminal);
  const killed = async () =>
    (await readFile(calls, "utf8"))
      .split("\n")
      .filter(Boolean)
      .some((line) => JSON.parse(line).closed === id);
  assert.equal(await killed(), false, "removal sends no kill");
  await terminal.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(removed).toHaveCount(0);
  await expect.poll(killed).toBe(true);
  await navigation.getByRole("button", { name: "General", exact: true }).click();
  await navigation.getByRole("button", { name: "Hosts", exact: true }).click();
  await expect(page.getByText("No hosts", { exact: true })).toBeVisible();
  await expect(removed).toHaveCount(0);
  await expect(page.locator(".terminal-tile[data-kind='shell']")).toHaveCount(0);
});

test("Closing the owner window stops a removed host's origin repair", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { board, app, page, card, calls, updateScenario } = await hostsFixture(context);
  const owner = await app.evaluate(
    ({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().find(
        (window) => window.webContents.getURL() === "app://bundle/settings.html",
      ).id,
  );
  await board.evaluate(() => window.desktop.appMenu.execute("new-window"));
  await expect
    .poll(() => app.windows().filter((window) => window.url() === "app://bundle/index.html").length)
    .toBe(2);
  const other = app
    .windows()
    .find((window) => window !== board && window.url() === "app://bundle/index.html");
  assert.ok(other);
  await app.evaluate(({ BrowserWindow }, id) => {
    const window = BrowserWindow.fromId(id);
    window.setMinimumSize(1100, 560);
    window.setContentSize(1100, 560);
    window.focus();
  }, owner);
  await expect
    .poll(() =>
      app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).isFocused(), owner),
    )
    .toBe(true);
  const failedOrigin = {
    origin: "origin-host-key",
    facts: { tools: [{ id: "git", state: "ready", signIn: "unknown" }] },
  };
  await updateScenario(failedOrigin);
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  const trust = card.getByRole("button", { name: "Trust host key…", exact: true });
  await expect(trust).toBeEnabled();
  const holdFonts = () =>
    page.evaluate(() => {
      const load = document.fonts.load;
      const gate = new Promise((resolve) => {
        window.releaseOriginFonts = () => {
          document.fonts.load = load;
          resolve();
        };
      });
      document.fonts.load = async (...args) => {
        await gate;
        return load.apply(document.fonts, args);
      };
    });
  const releaseFonts = () => page.evaluate(() => window.releaseOriginFonts());
  await holdFonts();
  await updateScenario({ ...failedOrigin, deferOriginPrompt: true });
  await trust.click();
  const terminal = page.getByRole("region", { name: "Origin host key terminal", exact: true });
  const terminalView = terminal.locator(".host-terminal-view");
  const terminalScreen = terminal.locator(".xterm-screen");
  await expect(terminalView).toHaveCount(1);
  await expect(terminalScreen).toHaveCount(0);
  // Playwright can scroll the Trust button into view. Establish the starting
  // position while font readiness still blocks the terminal attachment.
  await page.locator(".settings-stage").evaluate((stage) => {
    stage.scrollTop = 0;
  });
  await expect(terminalView).not.toBeInViewport();
  await releaseFonts();
  await expect(terminalView).toBeInViewport({ ratio: 1 });
  await updateScenario(failedOrigin);
  await expect(terminalScreen).toContainText("continue connecting");
  await expect(terminalView).toBeInViewport({ ratio: 1 });
  const id = await page.evaluate(
    async () =>
      (await window.desktop.workspace()).terminals.find((row) => row.recipe && !row.exited)?.id,
  );
  assert.ok(id);
  // Hold the replacement xterm's first open behind its normal font-readiness
  // barrier. The SSH prompt is already in the remote terminal's replay.
  await holdFonts();
  await card.getByRole("button", { name: "Remove", exact: true }).click();
  const removed = page.getByRole("region", { name: "Origin trust · fixture-cloud", exact: true });
  await expect(removed.getByRole("button", { name: "Stop", exact: true })).toBeEnabled();
  await expect(removed.locator(".xterm-screen")).toHaveCount(0);
  await releaseFonts();
  await expectOriginPrompt(removed);

  const closed = page.waitForEvent("close");
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).close(), owner);
  const stop = await confirmationPage(app, "Stop the install?");
  await stop.getByRole("button", { name: "Stop", exact: true }).click();
  await closed;
  assert.ok(
    (await readFile(calls, "utf8"))
      .trim()
      .split("\n")
      .some((line) => JSON.parse(line).closed === id),
  );
  const snapshot = await other.evaluate(() => window.desktop.workspace());
  assert.equal(
    snapshot.terminals.some((row) => row.id === id),
    false,
  );
  assert.equal(other.isClosed(), false);
});

test("Agents scopes use trusted consent and fixed recipes for host plugin installation", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, card, calls, recipeCalls, updateScenario } = await hostsFixture(context);
  const agent = {
    id: "agy",
    state: "ready",
    // Seed a distinct value so the test can observe the sign-in row being refreshed.
    signIn: "signed-out",
    details: {
      path: "/bin/agy",
      version: "1.4.12",
      capabilities: ["Resume"],
      plugin: "not-installed",
    },
  };
  await updateScenario({
    facts: { agents: [{ id: "claude", state: "ready" }, { id: "codex", state: "missing" }, agent] },
  });
  await card.getByRole("button", { name: "Open", exact: true }).click();
  await page.getByRole("tab", { name: "Global", exact: true }).click();
  const enableAntigravity = page.getByRole("checkbox", { name: "Enable Antigravity", exact: true });
  await enableAntigravity.click();
  await expect
    .poll(() => page.evaluate(async () => (await window.desktop.setupState()).settings.agents.agy))
    .toBe(true);
  await expect(enableAntigravity).toBeChecked();
  await page.getByRole("tab", { name: "Machines", exact: true }).click();
  await page
    .getByRole("combobox", { name: "Machine", exact: true })
    .selectOption("host:fixture-cloud");
  await page.getByRole("button", { name: "Re-check fixture-cloud", exact: true }).click();
  await page.getByRole("button", { name: "Install plugin", exact: true }).click();
  let disclosure = await confirmationPage(app, "Install Foom plugin on host?");
  await expect(disclosure.getByRole("alertdialog")).toHaveAccessibleName(
    "Install Foom plugin on host?",
  );
  await expect(disclosure.getByRole("alertdialog")).toContainText("foom-host --stage-plugin agy");
  assert.equal(await readFile(recipeCalls, "utf8"), "");
  await disclosure.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("button", { name: "Install plugin", exact: true })).toBeEnabled();
  assert.equal(await readFile(recipeCalls, "utf8"), "");
  // A live compatible daemon can still serve observations, but its bundled
  // plugin must not be installed under this desktop's approval.
  await updateScenario({
    compatibleBuild: true,
    facts: { agents: [agent] },
  });
  await page.getByRole("button", { name: "Install plugin", exact: true }).click();
  disclosure = await confirmationPage(app, "Install Foom plugin on host?");
  await disclosure.getByRole("button", { name: "Install plugin", exact: true }).click();
  const failure = page.getByRole("dialog", { name: "Action failed", exact: true });
  await expect(failure).toBeVisible();
  assert.equal(await readFile(recipeCalls, "utf8"), "");
  await failure.getByRole("button", { name: "Dismiss", exact: true }).click();
  await updateScenario({ facts: { agents: [agent] } });
  await page.getByRole("button", { name: "Install plugin", exact: true }).click();
  disclosure = await confirmationPage(app, "Install Foom plugin on host?");
  await disclosure.getByRole("button", { name: "Install plugin", exact: true }).click();
  await expect
    .poll(
      async () => (await readFile(recipeCalls, "utf8")).trim().split("\n").filter(Boolean).length,
    )
    .toBe(2);
  assert.deepEqual(
    (await readFile(recipeCalls, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
    [
      ["foom-host", "--stage-plugin", "agy"],
      ["agy", "plugin", "install", "{stagedPlugin}"],
    ],
  );
  const settings = page.getByRole("region", { name: "Settings", exact: true });
  const agy = settings.getByRole("region", { name: "Antigravity", exact: true });
  const terminal = agy.getByRole("region", { name: "Antigravity plugin terminal", exact: true });
  await expect(terminal.locator(".xterm-screen")).toContainText("agy plugin install");
  await expect(terminal.getByRole("button", { name: "Stop", exact: true })).toBeEnabled();
  await expect(settings).toBeVisible();
  await expect(page.locator(".terminal-tile[data-kind='shell']")).toHaveCount(0);
  await captureHosts(app, page, "1260/plugin-install", agy);
  await page.getByRole("tab", { name: "Global", exact: true }).click();
  await expect(terminal).toHaveCount(0);
  await page.getByRole("tab", { name: "Machines", exact: true }).click();
  await expect(terminal.locator(".xterm-screen")).toContainText("agy plugin install");
  await expect(agy.getByText("Signed out", { exact: true })).toBeVisible();
  const checkpoint = (await readFile(calls, "utf8")).split("\n").filter(Boolean).length;
  const inspections = async () =>
    (await readFile(calls, "utf8"))
      .split("\n")
      .filter(Boolean)
      .slice(checkpoint)
      .map((line) => JSON.parse(line))
      .filter(({ message }) => message.operation === "inspect");
  const targets = async () =>
    (await inspections()).filter(({ phase }) => !phase).map(({ message }) => message.target);
  const toolCheck = { kind: "tool", tool: "agy" };
  const completed = {
    recipeExit: 0,
    facts: {
      agents: [
        { id: "claude", state: "ready" },
        { id: "codex", state: "missing" },
        { ...agent, signIn: "unknown", details: { ...agent.details, plugin: "present" } },
      ],
    },
  };
  await updateScenario({ ...completed, hold: "inspect" });
  await expect(terminal.getByRole("status")).toHaveText("Done");
  await expect(terminal.locator(".xterm-screen")).toHaveCount(0);
  // The tool reply gates the following sign-in request, even after the terminal exits.
  await expect
    .poll(async () =>
      (await inspections())
        .filter(({ phase }) => phase === "held")
        .map(({ message }) => message.target),
    )
    .toEqual([toolCheck]);
  assert.deepEqual(await targets(), [toolCheck]);
  await updateScenario(completed);
  await expect(agy.getByText("Present · use agy to manage", { exact: true })).toBeVisible();
  await expect(agy.getByRole("button", { name: "Install plugin", exact: true })).toHaveCount(0);
  // The tool row preserves sign-in. Wait for the separate sign-in reply to be applied.
  await expect(agy.getByText("Sign-in unknown", { exact: true })).toBeVisible();
  assert.deepEqual(await targets(), [toolCheck, { kind: "sign-in", tool: "agy" }]);
  await expect(settings).toBeVisible();
  await expect(page.locator(".terminal-tile[data-kind='shell']")).toHaveCount(0);
});

test("Agents keeps fixed Codex device sign-in in Settings and refreshes sign-in on exit", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { page, card, calls, recipeCalls, updateScenario } = await hostsFixture(context);
  const codex = { id: "codex", state: "ready", signIn: "signed-out" };
  await updateScenario({ facts: { agents: [codex] } });
  await card.getByRole("button", { name: "Open", exact: true }).click();
  await page.getByRole("button", { name: "Re-check fixture-cloud", exact: true }).click();
  const agent = page.getByRole("region", { name: "Codex", exact: true });
  await agent.getByRole("button", { name: "Sign in", exact: true }).click();
  const terminal = agent.getByRole("region", { name: "Agent sign-in terminal", exact: true });
  await expect(terminal.locator(".xterm-screen")).toContainText("FIXTURE_RECIPE_COMPLETE");
  assert.deepEqual(JSON.parse((await readFile(recipeCalls, "utf8")).trim()), [
    "codex",
    "login",
    "--device-auth",
  ]);
  await expect(page.getByRole("region", { name: "Settings", exact: true })).toBeVisible();
  await expect(page.locator(".terminal-tile[data-kind='shell']")).toHaveCount(0);
  const checkpoint = (await readFile(calls, "utf8")).trim().split("\n").length;
  await updateScenario({
    recipeExit: 0,
    facts: { agents: [{ ...codex, signIn: "signed-in" }] },
  });
  await expect(terminal.getByRole("status")).toHaveText("Done");
  await expect(terminal.locator(".xterm-screen")).toHaveCount(0);
  await expect(agent.getByText("Signed in", { exact: true })).toBeVisible();
  const inspected = (await readFile(calls, "utf8"))
    .trim()
    .split("\n")
    .slice(checkpoint)
    .map((line) => JSON.parse(line).message)
    .filter(({ operation }) => operation === "inspect");
  assert.deepEqual(
    inspected.map(({ target }) => target),
    [{ kind: "sign-in", tool: "codex" }],
  );
});

test("Agents Global list and machine picker scale to twelve agents and twelve saved hosts", {
  timeout: deadline(60000),
}, async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "agents-picker-"));
  removeAfterApps(context, root);
  const home = path.join(root, "home");
  const profile = path.join(root, "profile");
  const bin = path.join(root, "bin");
  const manifests = path.join(home, ".foom", "config", "agents");
  await Promise.all([mkdir(manifests, { recursive: true }), mkdir(profile), mkdir(bin)]);
  const template = JSON.parse(
    await readFile(path.join(__dirname, "../fixtures/agent-plugin-v2.json"), "utf8"),
  );
  for (const [index, name] of [
    "Review",
    "Research",
    "Docs",
    "Infra",
    "Tests",
    "Release",
  ].entries()) {
    const id = `sample-${index}`;
    await writeFile(
      path.join(manifests, `${id}.json`),
      JSON.stringify({ ...template, id, name, executables: [id] }),
    );
  }
  const agents = [
    {
      id: "claude",
      state: "ready",
      signIn: "signed-in",
      details: {
        path: "/usr/local/bin/claude",
        version: "2.3.1",
        capabilities: ["Hooks", "MCP", "Resume"],
      },
    },
    { id: "codex", state: "missing" },
    {
      id: "agy",
      state: "ready",
      signIn: "signed-in",
      details: {
        path: "/usr/local/bin/agy",
        version: "1.4.12",
        capabilities: ["Resume"],
        plugin: "not-installed",
      },
    },
    {
      id: "copilot",
      state: "ready",
      signIn: "signed-out",
      details: { path: "/usr/local/bin/copilot", version: "0.0.351", capabilities: ["MCP"] },
    },
  ];
  const facts = {
    codeFolder: "/remote/code",
    version: "0.1.0",
    sessions: 0,
    cores: 8,
    load: [0, 0, 0],
    memoryTotal: 8000,
    memoryAvailable: 4000,
    requirements: { distro: "debian", libc: "supported", packageManager: "apt" },
    agents,
  };
  const result = { ok: true, facts };
  const registeredHosts = Array.from({ length: 12 }, (_, index) => ({
    host: `saved-machine-${index + 1}`,
    nickname: index === 11 ? "Archive" : `Build ${index + 1}`,
    codeFolder: "/remote/code",
    observation: {
      checkedAt: 1700000000000,
      lastAgents: { checkedAt: 1700000000000, result },
      preflight: {
        ssh: { state: "pass" },
        platform: { state: "pass" },
        artifact: { state: "pass" },
        repositories: [],
        result: index === 11 ? { ok: false, reason: "unreachable" } : result,
      },
    },
  }));
  await writeFile(
    path.join(profile, "settings.json"),
    JSON.stringify({
      version: 1,
      settings: {
        setupComplete: true,
        checkForUpdates: false,
        restoreSessions: false,
        registeredHosts,
        agents: {
          claude: true,
          codex: true,
          agy: true,
          copilot: true,
          opencode: true,
          pi: true,
          ...Object.fromEntries(Array.from({ length: 6 }, (_, index) => [`sample-${index}`, true])),
        },
      },
    }),
  );
  const app = await launchApp(context, {
    fixture: "empty-board",
    args: [`--user-data-dir=${profile}`],
    env: { HOME: home, PATH: bin },
  });
  const board = await boardPage(app);
  const page = await openSettingsScreen(board, "agents");
  await expect(page.locator(".agent-global-row")).toHaveCount(12);
  await expect(page.getByRole("tab")).toHaveCount(2);
  await expect(page.locator(".agent-global-row textarea")).toHaveCount(12);
  await expect(page.locator(".agent-manifest")).toHaveCount(6);
  await expect(page.getByRole("combobox", { name: "Machine" })).toHaveCount(0);
  await expect(page.getByRole("checkbox", { name: "Attach hooks" })).toBeVisible();
  const resize = async (width) => {
    await app.evaluate(({ BrowserWindow }, width) => {
      const window = BrowserWindow.getAllWindows().find(
        (window) => window.webContents.getURL() === "app://bundle/settings.html",
      );
      window.setMinimumSize(320, 400);
      window.setContentSize(width, 960);
    }, width);
    await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width);
  };
  const capture = async (name, mode, width) => {
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      .toBe(true);
    if (process.env.FOOM_AGENT_SCOPES_SCREENSHOTS === "1")
      await page.screenshot({ path: evidencePath(`1070-step2/${name}-${mode}-${width}.png`) });
  };
  const reviewCaptures = process.env.FOOM_AGENT_SCOPES_SCREENSHOTS === "1";
  for (const width of [1280, 480]) {
    await resize(width);
    const modes = reviewCaptures ? ["light", "dark"] : [width === 1280 ? "light" : "dark"];
    for (const mode of modes) {
      await page.evaluate(
        (mode) => window.desktop.saveSetup({ interfaceTheme: `eclipse-${mode}` }),
        mode,
      );
      await expect
        .poll(() => page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches))
        .toBe(mode === "dark");
      await page.getByRole("tab", { name: "Global", exact: true }).click();
      await capture("global", mode, width);
      await page.getByRole("tab", { name: "Machines", exact: true }).click();
      const picker = page.getByRole("combobox", { name: "Machine", exact: true });
      await expect(picker.locator("option")).toHaveCount(13);
      if (width === 1280 && mode === "light") await expect(picker).toHaveValue("local");
      await expect(page.getByRole("checkbox", { name: "Attach hooks" })).toHaveCount(0);
      await picker.selectOption("local");
      await capture("machines", mode, width);
      await picker.selectOption("host:saved-machine-1");
      await expect(page.getByRole("region", { name: "Claude Code", exact: true })).toContainText(
        "2.3.1",
      );
      const codex = page.getByRole("region", { name: "Codex", exact: true });
      assert.equal(
        await codex
          .locator(".agent-status")
          .evaluate((element) => getComputedStyle(element).fontSize),
        "13px",
      );
      const signedOut = page
        .getByRole("region", { name: "GitHub Copilot", exact: true })
        .locator(".agent-status");
      await expect(signedOut).toHaveText("Signed out");
      await expect(signedOut.locator("svg circle")).toHaveCount(1);
      await expect(page.getByRole("button", { name: "Install plugin", exact: true })).toBeEnabled();
      await capture("remote-plugin", mode, width);
      await picker.selectOption("host:saved-machine-12");
      await expect(page.getByText(/Offline · Last checked/)).toBeVisible();
      await expect(page.getByRole("region", { name: "Claude Code", exact: true })).toContainText(
        "2.3.1",
      );
      assert.equal(await page.locator(".agents-panel button:not(:disabled)").count(), 0);
      const list = page.getByRole("region", { name: "Machine agents", exact: true });
      const scrollTrace = await list.evaluateHandle((element) => {
        const events = [];
        const started = performance.now();
        let completedScrolls = 0;
        const record = (event) => {
          if (event.type.startsWith("key") && !["Home", "End"].includes(event.key)) return;
          if (["scroll", "scrollend"].includes(event.type) && event.target !== element) return;
          if (event.type === "scrollend") completedScrolls++;
          const active = document.activeElement;
          if (events.length === 80) events.shift();
          events.push({
            ms: Math.round(performance.now() - started),
            event: event.type,
            key: event.key,
            scrollTop: element.scrollTop,
            maximum: element.scrollHeight - element.clientHeight,
            connected: element.isConnected,
            focused: active === element,
            activeTag: active?.tagName,
            activeLabel: active?.getAttribute("aria-label"),
          });
        };
        const types = ["keydown", "keyup", "focusin", "focusout", "scroll", "scrollend"];
        for (const type of types) document.addEventListener(type, record, true);
        record({ type: "start" });
        return {
          completedScrolls: () => completedScrolls,
          stop() {
            record({ type: "stop" });
            for (const type of types) document.removeEventListener(type, record, true);
            return events;
          },
        };
      });
      try {
        await list.focus();
        await expect(list).toBeFocused();
        await page.keyboard.press("End");
        // The rounded endpoint can precede native animation completion. On macOS,
        // Home in that window can be lost while End is finishing (#1183).
        // Observe scrollend as well as the position before reversing direction.
        await expect
          .poll(() =>
            list.evaluate(
              (element) =>
                element.scrollTop > 0 &&
                Math.abs(element.scrollHeight - element.clientHeight - element.scrollTop) <= 1,
            ),
          )
          .toBe(true);
        await expect.poll(() => scrollTrace.evaluate((trace) => trace.completedScrolls())).toBe(1);
        await expect(list).toBeFocused();
        await page.keyboard.press("Home");
        await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBe(0);
        await expect.poll(() => scrollTrace.evaluate((trace) => trace.completedScrolls())).toBe(2);
        await expect(list).toBeFocused();
      } finally {
        const events = await scrollTrace.evaluate((trace) => trace.stop());
        context.diagnostic(`Machine agents scroll (${mode}, ${width}): ${JSON.stringify(events)}`);
        await scrollTrace.dispose();
      }
      await expect(page.getByText(/^Off:/)).toHaveCount(0);
      await capture("offline", mode, width);
    }
  }
  await assertAccessible(page);
});

test("Hosts accepts new SSH keys only through the trusted askpass dialog", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, card, capture, updateScenario, knownHosts, calls } = await hostsFixture(
    context,
    false,
    { sshFailure: "unknown" },
  );
  const trust = card.getByRole("button", { name: "Trust host key…", exact: true });
  await expect(trust).toBeEnabled();
  await expect(card.locator(".host-check-row")).toHaveCount(1);
  for (const text of [
    "Platform",
    "Remote daemon",
    "Code folder",
    "git / gh",
    "Agents",
    "Git access",
    "Checked out repositories",
    "Host facts",
  ]) {
    await expect(card.getByText(text, { exact: true })).toHaveCount(0);
  }
  await expect(card.locator(".host-repositories, .host-footer, .host-details")).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Remove", exact: true })).toBeVisible();
  await expect(card.getByRole("region", { name: "Host check output", exact: true })).toHaveCount(0);
  assert.equal(
    (await readFile(calls, "utf8")).trim(),
    "",
    "No daemon or repository request before SSH trust",
  );
  const state = await page.evaluate(() => window.desktop.hosts({ action: "list" }));
  assert.ok(
    state.hosts[0].observation.preflight.repositories.every(
      (repo) => repo.origin.state === "not-checked",
    ),
  );
  const screenshots = process.env.FOOM_HOST_KEY_SCREENSHOTS === "1";
  if (screenshots) await capture("1059/round4-untrusted-card");
  for (const mode of ["light", "dark"]) {
    await page.evaluate(
      (mode) => window.desktop.saveSetup({ interfaceTheme: `eclipse-${mode}` }),
      mode,
    );
    await expect(trust).toHaveCSS(
      "background-color",
      mode === "light" ? "rgb(91, 43, 217)" : "rgb(155, 107, 255)",
    );
    for (const name of ["SSH"]) {
      const row = card
        .locator(".host-check-row")
        .filter({ has: page.getByText(name, { exact: true }) });
      const status = row.locator(".host-status");
      await expect(status).toHaveClass(/host-need/u);
      await expect(status).toHaveCSS(
        "color",
        mode === "light" ? "rgb(140, 80, 0)" : "rgb(255, 178, 62)",
      );
      const marker = status.locator(".host-symbol");
      await expect(marker).toHaveText("");
      await expect(marker).toHaveCSS("border-radius", "50%");
      await expect(marker).not.toHaveCSS("box-shadow", "none");
      await expect(marker).toHaveCSS(
        "background-color",
        mode === "light" ? "rgb(217, 130, 0)" : "rgb(255, 178, 62)",
      );
    }
    await trust.click();
    const dialog = await confirmationPage(app, "Trust host key?");
    await expect(
      dialog.getByRole("heading", { name: "Trust host key?", exact: true }),
    ).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
    await expect(
      dialog.getByText(
        "Compare this fingerprint with a trusted source before accepting. OpenSSH will save this key in known_hosts.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(dialog.getByText(`SHA256:${"a".repeat(43)}`, { exact: true })).toBeVisible();
    if (screenshots)
      await dialog.screenshot({ path: evidencePath(`1059/trust-dialog-${mode}.png`) });
    await dialog.keyboard.press("Escape");
    await expect(trust).toBeEnabled();
    assert.equal(await readFile(knownHosts, "utf8"), "");
  }
  await trust.click();
  const dialog = await confirmationPage(app, "Trust host key?");
  await dialog.getByRole("button", { name: "Trust host key", exact: true }).click();
  await expect(card.getByText("Pass · Host key trusted", { exact: true })).toBeVisible();
  assert.equal(await readFile(knownHosts, "utf8"), "fixture-cloud fixture-key\n");
  await expect(card.getByRole("region", { name: "Host check output", exact: true })).toHaveCount(0);
  for (const text of ["Platform", "Remote daemon", "Code folder", "Agents", "Host facts"]) {
    await expect(card.getByText(text, { exact: true }).first()).toBeVisible();
  }
  await expect(card.locator(".host-footer")).toBeVisible();
  assert.ok((await readFile(calls, "utf8")).includes('"operation":"inspect"'));
  if (screenshots) await capture("1059/accepted-key-row");
  await updateScenario({ sshFailure: "changed" });
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await expect(card.getByText("Host key changed", { exact: true }).first()).toBeVisible();
  const changedStatuses = card.locator(".host-status").filter({ hasText: "Host key changed" });
  await expect(changedStatuses).toHaveCount(1);
  for (const status of await changedStatuses.all()) {
    await expect(status).toHaveClass(/host-fail/u);
    await expect(status.locator(".host-symbol")).toHaveText("×");
  }
  await expect(trust).toHaveCount(0);
  assert.equal(await readFile(knownHosts, "utf8"), "fixture-cloud fixture-key\n");
  await updateScenario({ loginRejected: true });
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await expect(card.getByText("Login rejected", { exact: true }).first()).toBeVisible();
  await expect(trust).toHaveCount(0);
});

test("Hosts shows a changed SSH key when saving the checklist fails", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, card, capture, updateScenario } = await hostsFixture(context);
  const profile = await app.evaluate(({ app }) => app.getPath("userData"));
  const savedObservation = () =>
    page.evaluate(
      async () => (await window.desktop.setupState()).settings.registeredHosts[0].observation,
    );
  const saved = await savedObservation();
  assert.equal(saved.preflight.ssh.state, "pass");
  const ssh = card.locator(".host-check-row").filter({
    has: page.getByRole("button", { name: "Reload SSH", exact: true }),
  });
  await expect(ssh.getByText("Pass · Host key trusted", { exact: true })).toBeVisible();
  await updateScenario({ sshFailure: "changed" });
  try {
    await chmod(profile, 0o555);
    await ssh.getByRole("button", { name: "Reload SSH", exact: true }).click();
    await expect(page.getByText("Unable to update hosts", { exact: true })).toBeVisible();
    await expect(ssh.getByText("Host key changed", { exact: true })).toBeVisible();
    assert.deepEqual(await savedObservation(), saved);
    await page.evaluate(() => window.desktop.hosts({ action: "list" }));
    const check = card.getByRole("button", { name: "Check capabilities", exact: true });
    await check.click();
    await expect(check).toBeEnabled();
    await expect(page.getByText("Unable to update hosts", { exact: true })).toBeVisible();
    await expect(ssh.getByText("Host key changed", { exact: true })).toBeVisible();
    await expect(ssh.getByText("Pass · Host key trusted", { exact: true })).toHaveCount(0);
    assert.deepEqual(await savedObservation(), saved);
  } finally {
    await chmod(profile, 0o700);
  }
  await capture("1259/changed-key-save-failed");

  await card.getByText("Host facts", { exact: true }).click();
  const facts = card.locator(".host-details");
  await facts.getByRole("button", { name: "Refresh facts", exact: true }).click();
  await expect(facts.getByText("Host key changed", { exact: true })).toBeVisible();
  await expect(ssh.getByText("Host key changed", { exact: true })).toBeVisible();
  assert.deepEqual(await savedObservation(), saved);

  await updateScenario({});
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await expect(ssh.getByText("Pass · Host key trusted", { exact: true })).toBeVisible();
});

test("Hosts orders SSH checks across two open Settings windows", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { board, app, page, card, updateScenario } = await hostsFixture(context);
  await board.evaluate(() => window.desktop.appMenu.execute("new-window"));
  await expect
    .poll(() => app.windows().filter((window) => window.url() === "app://bundle/index.html").length)
    .toBe(2);
  const other = app
    .windows()
    .find((window) => window !== board && window.url() === "app://bundle/index.html");
  const sharedSettings = await openSettingsScreen(other, "hosts");
  assert.equal(sharedSettings, page);
  const otherCard = sharedSettings.getByRole("region", { name: "fixture-cloud", exact: true });
  const check = (hostCard) =>
    hostCard.getByRole("button", { name: "Check capabilities", exact: true });
  const ssh = (hostCard) =>
    hostCard.locator(".host-check-row").filter({
      has: hostCard.page().getByRole("button", { name: "Reload SSH", exact: true }),
    });
  const checkedAt = (hostCard) => hostCard.locator(".host-footer time").getAttribute("datetime");
  const saveCheck = async (hostCard) => {
    const previous = await checkedAt(hostCard);
    await check(hostCard).click();
    await expect.poll(() => checkedAt(hostCard)).not.toBe(previous);
    return checkedAt(hostCard);
  };
  await saveCheck(card);
  await card.getByText("Host facts", { exact: true }).click();
  const panel = card.locator(".host-details");
  const refresh = panel.getByRole("button", { name: "Refresh facts", exact: true });

  await updateScenario({ sshFailure: "changed" });
  const changedAt = await saveCheck(otherCard);
  await expect(ssh(otherCard).getByText("Host key changed", { exact: true })).toBeVisible();
  await expect(card.locator(".host-footer time")).toHaveAttribute("datetime", changedAt);
  await refresh.click();
  await expect(panel.getByText("Host key changed", { exact: true })).toBeVisible();
  await expect(ssh(card).getByText("Host key changed", { exact: true })).toBeVisible();

  await updateScenario({});
  const trustedAt = await saveCheck(otherCard);
  await expect(ssh(card).getByText("Pass · Host key trusted", { exact: true })).toBeVisible();
  const profile = await app.evaluate(({ app }) => app.getPath("userData"));
  try {
    await chmod(profile, 0o555);
    await updateScenario({ sshFailure: "changed" });
    await check(card).click();
    await expect(page.getByText("Unable to update hosts", { exact: true })).toBeVisible();
    await expect(ssh(card).getByText("Host key changed", { exact: true })).toBeVisible();
    assert.equal(await openSettingsScreen(other, "hosts"), page);
    await expect(sharedSettings.getByText("Unable to update hosts", { exact: true })).toBeVisible();
    await expect(ssh(otherCard).getByText("Host key changed", { exact: true })).toBeVisible();
    await expect(card.locator(".host-footer time")).toHaveAttribute("datetime", trustedAt);
    const otherFacts = otherCard.locator(".host-details");
    await otherFacts.getByRole("button", { name: "Refresh facts", exact: true }).click();
    await expect(otherFacts.getByText("Host key changed", { exact: true })).toBeVisible();
    await expect(ssh(otherCard).getByText("Host key changed", { exact: true })).toBeVisible();
  } finally {
    await chmod(profile, 0o700);
  }

  await updateScenario({});
  const restoredAt = await saveCheck(otherCard);
  await expect(ssh(otherCard).getByText("Pass · Host key trusted", { exact: true })).toBeVisible();
  await expect(card.locator(".host-footer time")).toHaveAttribute("datetime", restoredAt);
  await refresh.click();
  await expect(panel.getByText("CPU cores", { exact: true })).toBeVisible();
  await expect(ssh(card).getByText("Pass · Host key trusted", { exact: true })).toBeVisible();
});

test("Hosts reloads the folder row after the first checklist write fails", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { page, card, updateScenario } = await hostsFixture(
    context,
    false,
    {},
    {
      failFirstChecklistSave: true,
    },
  );
  await expect(page.getByText("Unable to update hosts", { exact: true })).toBeVisible();
  const reload = card.getByRole("button", { name: "Reload Code folder", exact: true });
  const folder = card.locator(".host-check-row").filter({
    has: page.getByRole("button", { name: "Reload Code folder", exact: true }),
  });
  await expect(folder.getByText("Pass · Valid", { exact: true })).toBeVisible();
  const checked = card.locator(".host-footer time");
  await expect(checked).toHaveCount(0);
  await updateScenario({ facts: { folder: { state: "fail", reason: "folder-missing" } } });
  await reload.click();
  await expect(folder.getByText("Code folder does not exist", { exact: true })).toBeVisible();
  await expect(card.getByText("Pass · Host key trusted", { exact: true })).toBeVisible();
  await expect(checked).toHaveCount(1);
  const checkedAt = await checked.getAttribute("datetime");
  assert.ok(checkedAt);
  const reloadSSH = card.getByRole("button", { name: "Reload SSH", exact: true });
  await reloadSSH.click();
  await expect(reloadSSH).toBeEnabled();
  await expect(page.getByText("Unable to update hosts", { exact: true })).toHaveCount(0);
  await expect(checked).toHaveAttribute("datetime", checkedAt);
});

test("Hosts reopening shows a failed SSH row write without a key classification", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { board, app, page: initialPage } = await hostsFixture(context);
  let page = initialPage;
  const card = () => page.getByRole("region", { name: "fixture-cloud", exact: true });
  const profile = await app.evaluate(({ app }) => app.getPath("userData"));
  const ssh = () =>
    card()
      .locator(".host-check-row")
      .filter({
        has: page.getByRole("button", { name: "Reload SSH", exact: true }),
      });
  try {
    await chmod(profile, 0o555);
    await app.evaluate(({ app }) => {
      const load = process
        .getBuiltinModule("node:module")
        .createRequire(app.getAppPath() + "/package.json");
      const transport = load("./build/main/terminals/remote-transport.js");
      const manage = transport.remoteManagement;
      transport.remoteManagement = (...args) =>
        args[2].target?.kind === "ssh"
          ? Promise.resolve({ ok: false, reason: "invalid-reply" })
          : manage(...args);
    });
    await ssh().getByRole("button", { name: "Reload SSH", exact: true }).click();
    await expect(ssh().getByText("Unable to check", { exact: true })).toBeVisible();
    await closeSettingsScreen(page);
    page = await openSettingsScreen(board, "hosts");
    await expect(ssh().getByText("Unable to save", { exact: true })).toBeVisible();
  } finally {
    await chmod(profile, 0o700);
  }
});

test("Hosts fences a trusted retry already inside the profile writer", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, card, updateScenario } = await hostsFixture(context);
  const profile = await app.evaluate(({ app }) => app.getPath("userData"));
  const check = card.getByRole("button", { name: "Check capabilities", exact: true });
  const ssh = card.locator(".host-check-row").filter({
    has: page.getByRole("button", { name: "Reload SSH", exact: true }),
  });
  const saved = async () =>
    JSON.parse(await readFile(path.join(profile, "settings.json"), "utf8")).settings
      .registeredHosts[0].observation;
  const before = await saved();
  await updateScenario({ sshFailure: "changed" });
  await check.click();
  await expect.poll(async () => (await saved()).preflight.ssh.reason).toBe("host-key-changed");
  await expect(check).toBeEnabled();
  const durable = await saved();
  assert.notEqual(durable.checkedAt, before.checkedAt);
  await app.evaluate(({ app }) => {
    const load = process
      .getBuiltinModule("node:module")
      .createRequire(app.getAppPath() + "/package.json");
    const { SettingsStore } = load("./build/main/setup/settings.js");
    const update = SettingsStore.prototype.update;
    let rowAttempts = 0;
    SettingsStore.prototype.update = async function (patch, canCommit) {
      const ssh = patch.registeredHosts?.[0]?.observation?.preflight.ssh;
      if (ssh?.state === "pass") {
        if (++rowAttempts === 1) throw new Error("Fixture refused trusted row");
        await new Promise((resolve) => {
          globalThis.releaseFixtureTrustedRetry = resolve;
        });
      } else if (ssh?.reason === "host-key-changed") {
        SettingsStore.prototype.update = update;
        throw new Error("Fixture refused newer changed-key write");
      }
      return update.call(this, patch, canCommit);
    };
  });
  await updateScenario({});
  await ssh.getByRole("button", { name: "Reload SSH", exact: true }).click();
  const warning = page.getByText("Unable to update hosts", { exact: true });
  await expect(warning).toBeVisible();
  await expect(ssh.getByText("Pass · Host key trusted", { exact: true })).toBeVisible();
  const retry = page.evaluate(() => window.desktop.hosts({ action: "list" }));
  try {
    await expect.poll(() => app.evaluate(() => !!globalThis.releaseFixtureTrustedRetry)).toBe(true);
    await updateScenario({ sshFailure: "changed" });
    await check.click();
    await expect(ssh.getByText("Host key changed", { exact: true })).toBeVisible();
  } finally {
    await app.evaluate(() => globalThis.releaseFixtureTrustedRetry?.());
  }
  await retry;
  await expect(check).toBeEnabled();
  await expect(warning).toBeVisible();
  assert.deepEqual(await saved(), durable);
});

test("Hosts list cannot save an older SSH retry over a pending changed-key check", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, card, updateScenario } = await hostsFixture(context);
  const profile = await app.evaluate(({ app }) => app.getPath("userData"));
  const before = await page.evaluate(async () => {
    const state = await window.desktop.setupState();
    return state.settings.registeredHosts[0].observation;
  });
  try {
    await chmod(profile, 0o555);
    await card.getByRole("button", { name: "Reload SSH", exact: true }).click();
    await expect(page.getByText("Unable to update hosts", { exact: true })).toBeVisible();
    await expect(card.getByText("Pass · Host key trusted", { exact: true })).toBeVisible();
  } finally {
    await chmod(profile, 0o700);
  }

  await app.evaluate(({ app }) => {
    const load = process
      .getBuiltinModule("node:module")
      .createRequire(app.getAppPath() + "/package.json");
    const { SettingsStore } = load("./build/main/setup/settings.js");
    const update = SettingsStore.prototype.update;
    SettingsStore.prototype.update = async function (patch, canCommit) {
      if (
        patch.registeredHosts?.some(
          (host) => host.observation?.preflight.ssh.reason === "host-key-changed",
        )
      ) {
        SettingsStore.prototype.update = update;
        await new Promise((resolve) => {
          globalThis.releaseFixtureSshWrite = resolve;
        });
      }
      return update.call(this, patch, canCommit);
    };
  });
  await updateScenario({ sshFailure: "changed" });
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  try {
    await expect.poll(() => app.evaluate(() => !!globalThis.releaseFixtureSshWrite)).toBe(true);
    const listed = await page.evaluate(() => window.desktop.hosts({ action: "list" }));
    assert.deepEqual(listed.hosts[0].observation, before);
    assert.deepEqual(listed.hosts[0].checklist.preflight.ssh, {
      state: "fail",
      reason: "host-key-changed",
    });
    assert.equal(listed.hosts[0].rowFailures, undefined);
    await expect(card.getByText("Host key changed", { exact: true })).toBeVisible();
  } finally {
    await app.evaluate(() => globalThis.releaseFixtureSshWrite?.());
  }
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const state = await window.desktop.setupState();
        return state.settings.registeredHosts[0].observation.preflight.ssh;
      }),
    )
    .toEqual({ state: "fail", reason: "host-key-changed" });
});

test("Hosts preload rejects an unversioned live SSH pass", {
  timeout: deadline(60000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "repository" });
  const board = await boardPage(app);
  const page = await openSettingsScreen(board, "general");
  await app.evaluate(({ ipcMain }) => {
    const preflight = {
      ssh: { state: "pass" },
      platform: { state: "not-checked" },
      artifact: { state: "fail", reason: "artifact-unavailable" },
      result: { ok: false, reason: "artifact-unavailable" },
      repositories: [],
    };
    const state = {
      hosts: [
        {
          host: "worker",
          registrationId: "00000000-0000-4000-8000-000000000001",
          codeFolder: "/code",
          observation: { checkedAt: 1, preflight },
        },
      ],
      locations: [],
    };
    ipcMain.removeHandler("setup:hosts");
    ipcMain.handle("setup:hosts", (_event, input) =>
      input.action === "preflight" ? { ...state, preflight } : state,
    );
  });
  const listed = await page.evaluate(() => window.desktop.hosts({ action: "list" }));
  assert.equal(listed.hosts[0].observation.preflight.ssh.state, "pass");
  await assert.rejects(
    () =>
      page.evaluate(() =>
        window.desktop.hosts({ action: "preflight", host: "worker", codeFolder: "/code" }),
      ),
    /Invalid setup:hosts response/u,
  );
});

test("Hosts preload carries the launch size refusal only in the setup action reply", {
  timeout: deadline(60000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "repository" });
  const board = await boardPage(app);
  const page = await openSettingsScreen(board, "general");
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("setup:hosts");
    ipcMain.handle("setup:hosts", () => ({
      hosts: [],
      locations: [],
      setupAgentFailure: "agent-launch-too-large",
      error: "private launch output",
    }));
  });
  const setup = await page.evaluate(() =>
    window.desktop.hosts({
      action: "setup-agent",
      host: "worker",
      registrationId: "00000000-0000-4000-8000-000000000001",
      codeFolder: "/code",
      agent: "claude",
      repositories: ["/repo"],
    }),
  );
  assert.deepEqual(setup, {
    hosts: [],
    locations: [],
    setupAgentFailure: "agent-launch-too-large",
  });
  const listed = await page.evaluate(() => window.desktop.hosts({ action: "list" }));
  assert.deepEqual(listed, { hosts: [], locations: [] });
});

test("Hosts preserves a changed SSH key warning when a queued trust attempt is refused", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { page, card, updateScenario, knownHosts } = await hostsFixture(context, false, {
    sshFailure: "unknown",
  });
  const reload = card.getByRole("button", { name: "Reload SSH", exact: true });
  const ssh = card.locator(".host-check-row").filter({
    has: page.getByRole("button", { name: "Reload SSH", exact: true }),
  });
  const trust = ssh.getByRole("button", { name: "Trust host key…", exact: true });
  await expect(trust).toBeEnabled();
  await updateScenario({ sshFailure: "changed", holdChangedKey: true });
  await reload.click();
  await expect(ssh.getByText("Checking…", { exact: true })).toBeVisible();
  await trust.click();
  await expect(trust).toBeDisabled();
  await updateScenario({ sshFailure: "changed" });

  await expect(
    ssh.getByText("Unable to trust host key · trust-not-eligible", { exact: true }),
  ).toBeVisible();
  await expect(ssh.getByText("Host key changed", { exact: true })).toBeVisible();
  await expect(trust).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Copy SSH command", exact: true })).toHaveCount(0);
  assert.equal(await readFile(knownHosts, "utf8"), "");
});

test("Hosts keeps an accepted key when the first recheck rejects login and offers the old-client fallback", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, card, updateScenario, knownHosts } = await hostsFixture(context, false, {
    sshFailure: "unknown",
    oldSsh: true,
  });
  await expect(card.getByRole("button", { name: "Trust host key…", exact: true })).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Copy SSH command", exact: true })).toBeVisible();
  await updateScenario({ sshFailure: "unknown", loginRejected: true });
  await card.getByRole("button", { name: "Reload SSH", exact: true }).click();
  await card.getByRole("button", { name: "Trust host key…", exact: true }).click();
  const dialog = await confirmationPage(app, "Trust host key?");
  await dialog.getByRole("button", { name: "Trust host key", exact: true }).click();
  await expect(card.getByText("Login rejected", { exact: true }).first()).toBeVisible();
  assert.equal(await readFile(knownHosts, "utf8"), "fixture-cloud fixture-key\n");
  await expect(card.getByRole("button", { name: "Trust host key…", exact: true })).toHaveCount(0);
});

test("Hosts never offers host-key trust from a remote command's forged SSH diagnostic", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { card, page, updateScenario } = await hostsFixture(context, false);
  for (const remoteHostKeyExit of [1, 255]) {
    await updateScenario({ remoteHostKeyExit });
    await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
    await expect(card.getByText("Host unreachable", { exact: true }).first()).toBeVisible();
    // The row can show progress before the completed result replaces saved facts.
    await expect(
      card.getByRole("button", { name: "Check capabilities", exact: true }),
    ).toBeEnabled();
    await expect(card.locator(".host-checks")).toHaveAttribute("aria-busy", "false");
    await expect(card.getByRole("button", { name: "Trust host key…", exact: true })).toHaveCount(0);
    const state = await page.evaluate(() => window.desktop.hosts({ action: "list" }));
    assert.equal(state.hosts[0].result.connection.ssh.reason, "unreachable");
  }
});

test("Hosts kills fixture SSH on live diagnostic overflow and removes its private file", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { card, page, updateScenario, overflowInfo } = await hostsFixture(context, false);
  await updateScenario({ diagnosticOverflow: true });
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await expect(card.getByText("Host unreachable", { exact: true }).first()).toBeVisible();
  // Checklist and background inventory probes finish independently. Wait for
  // the run, then observe cleanup for every fixture process instead of racing
  // the first failed row or checking only the last recorded process.
  await expect(card.getByRole("button", { name: "Check capabilities", exact: true })).toBeEnabled();
  const probes = (await readFile(overflowInfo, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(probes.length > 0);
  for (const { diagnostic, pid } of probes) {
    await expect
      .poll(async () => {
        try {
          await access(diagnostic);
          return false;
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          return true;
        }
      })
      .toBe(true);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  }
  await expect(card.getByRole("button", { name: "Trust host key…", exact: true })).toHaveCount(0);
  const state = await page.evaluate(() => window.desktop.hosts({ action: "list" }));
  assert.equal(state.hosts[0].result.connection.ssh.reason, "unreachable");
});

test("Hosts folder-change alerts keep unknown SSH keys in the needs-you tone", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { page, card, updateScenario } = await hostsFixture(context, false);
  await updateScenario({ sshFailure: "unknown" });
  await card.getByRole("button", { name: "Change folder", exact: true }).click();
  await page.getByLabel("Code folder", { exact: true }).fill("~/another");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const alert = page.getByRole("alert").filter({ hasText: "Host key not trusted" });
  await expect(alert).toBeVisible();
  await expect(alert.locator(".host-status")).toHaveClass(/host-need/u);
  await expect(alert.locator(".host-symbol")).toHaveText("");
});

test("Hosts removal prunes saved session rows and startup repairs already forgotten hosts", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const fixture = await hostsFixture(context);
  const profile = await fixture.app.evaluate(({ app }) => app.getPath("userData"));
  const repository = await fixture.page.evaluate(
    async () => (await window.desktop.workspace()).repositories[0].path,
  );
  await fixture.page.evaluate(() => window.desktop.saveSetup({ restoreSessions: false }));
  await quitAndWait(fixture.app, () => fixture.app.evaluate(({ app }) => app.quit()));
  const saved = {
    id: "forgotten-host-session",
    agent: "claude",
    repository,
    worktree: repository,
    branch: "main",
    running: false,
    remote: true,
    placement: { kind: "remote", host: "fixture-cloud" },
  };
  const sessionsFile = path.join(profile, "sessions.json");
  await writeFile(sessionsFile, JSON.stringify([saved]));
  const options = {
    fixture: "restored",
    args: [`--user-data-dir=${profile}`],
    env: { PATH: fixture.bin },
  };
  const app = await launchApp(context, options);
  const page = await boardPage(app);
  const rows = (page) =>
    page.evaluate(async () => (await window.desktop.workspace()).terminals.map((row) => row.id));
  await expect.poll(() => rows(page)).toEqual([saved.id]);
  await expect(page.locator(`[data-drag-session="${saved.id}"]`)).toBeVisible();
  const settings = await openSettingsScreen(page, "hosts");
  const card = settings.getByRole("region", { name: "fixture-cloud", exact: true });
  await expect(card.locator(".host-checks")).toHaveAttribute("aria-busy", "false");
  await card.getByRole("button", { name: "Remove", exact: true }).click();
  const cancelledRemoval = await confirmationPage(app, "Remove host and forget sessions?");
  await expect(cancelledRemoval.getByText("Dormant", { exact: true })).toBeVisible();
  await cancelledRemoval.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.poll(() => rows(page)).toEqual([saved.id]);
  await expect(card).toBeVisible();
  // Drain startup sidebar discovery before measuring requests caused by Forget.
  await page.evaluate(() => window.desktop.sidebarInventory());
  // Take the baseline only after consecutive polls observe a settled call log.
  let callsBefore;
  await expect
    .poll(
      async () => {
        const calls = await readFile(fixture.calls, "utf8");
        const settled = calls === callsBefore;
        callsBefore = calls;
        return settled;
      },
      { intervals: [500] },
    )
    .toBe(true);
  await card.getByRole("button", { name: "Remove", exact: true }).click();
  const removal = await confirmationPage(app, "Remove host and forget sessions?");
  await removal.getByRole("button", { name: "Remove and forget", exact: true }).click();
  await expect.poll(() => rows(page)).toEqual([]);
  await expect(page.locator(`[data-drag-session="${saved.id}"]`)).toHaveCount(0);
  await expect.poll(async () => JSON.parse(await readFile(sessionsFile, "utf8"))).toEqual([]);
  // Include the inventory refresh published by removal in the no-SSH assertion.
  await page.evaluate(() => window.desktop.sidebarInventory());
  assert.equal(
    await readFile(fixture.calls, "utf8"),
    callsBefore,
    "Forgetting never contacts SSH or closes a session",
  );
  await quitAndWait(app, () => app.evaluate(({ app }) => app.quit()));
  assert.equal(
    await readFile(fixture.calls, "utf8"),
    callsBefore,
    "Forgetting must not leave SSH or close calls running after removal",
  );
  const restarted = await launchApp(context, options);
  const restartedPage = await boardPage(restarted);
  await expect.poll(() => rows(restartedPage)).toEqual([]);
  await quitAndWait(restarted, () => restarted.evaluate(({ app }) => app.quit()));
  // Reproduce a profile written by an older build: no registration, but a saved row.
  await writeFile(sessionsFile, JSON.stringify([saved]));
  const stale = await launchApp(context, options);
  const stalePage = await boardPage(stale);
  await expect.poll(() => rows(stalePage)).toEqual([]);
  await expect(stalePage.locator(`[data-drag-session="${saved.id}"]`)).toHaveCount(0);
  await expect.poll(async () => JSON.parse(await readFile(sessionsFile, "utf8"))).toEqual([]);
});

async function assertGithubSignInLabel(card) {
  const label = card.locator(".host-check-name").filter({ hasText: "GitHub CLI sign-in" });
  await expect(label).toHaveCount(1);
  await expect(label).toHaveText("GitHub CLI sign-in PRs");
  await expect(card.locator(".host-check-name").filter({ hasText: /^gh sign-in/u })).toHaveCount(0);
}

test("Hosts gh device sign-in copies a strict code, opens only GitHub and refreshes one row", {
  skip: process.platform === "win32",
  timeout: deadline(30000),
}, async (context) => {
  const { app, page, card, calls, capture, updateScenario } = await hostsFixture(context);
  await updateScenario({ githubDevice: true });
  await expect(card.getByText("Signed out", { exact: true })).toBeVisible();
  await assertGithubSignInLabel(card);
  await capture("1067/signed-out");
  await card.locator(".github-token-note").screenshot({
    path: evidencePath("1067/plain-text-note.png"),
  });
  const checkedAt = await page.evaluate(
    async () =>
      (await window.desktop.setupState()).settings.registeredHosts[0].observation.checkedAt,
  );
  await card.getByRole("button", { name: "Sign in gh", exact: true }).click();
  const panel = card.getByRole("region", { name: "GitHub sign-in", exact: true });
  await expect(panel.getByText("ABCD-1234", { exact: true })).toBeVisible();
  await expect(panel.getByText("✓ Copied", { exact: true })).toBeVisible();
  await expect(panel.getByText("✓ Browser opened", { exact: true })).toBeVisible();
  assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), "ABCD-1234");
  assert.deepEqual(await app.evaluate(() => globalThis.githubDeviceUrls), [
    "https://github.com/login/device",
  ]);
  await expect(panel.getByRole("button", { name: "▸ Terminal" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await expect(
    card.getByText("Without a keyring, gh may store your token in plain text on this host."),
  ).toBeVisible();
  assert.equal(
    await panel
      .locator(".github-device-code")
      .evaluate((element) => getComputedStyle(element).fontSize),
    "26px",
  );
  await assertHostColumns(card);
  await assertGithubSignInLabel(card);
  await capture("1067/waiting");
  await assertAccessible(page);
  const before = (await readFile(calls, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter(({ message, phase }) => !phase && message.operation === "inspect");
  assert.deepEqual(before.at(-1).message.target, { kind: "platform" });
  await panel.getByRole("button", { name: "Copy code", exact: true }).click();
  await panel.getByRole("button", { name: "Open GitHub", exact: true }).click();
  assert.deepEqual(
    await app.evaluate(() => globalThis.githubDeviceUrls),
    Array(2).fill("https://github.com/login/device"),
  );
  // Authorization happens outside Foom. The fixture supplies only the resulting exit and status.
  await updateScenario({
    githubDevice: true,
    recipeExit: 0,
    facts: {
      tools: [
        { id: "git", state: "missing", signIn: "unknown" },
        { id: "gh", state: "ready", signIn: "signed-in" },
      ],
    },
  });
  await expect(panel).toHaveCount(0);
  await expect(card.getByText("Pass · Signed in", { exact: true })).toBeVisible();
  await assertGithubSignInLabel(card);
  await capture("1067/signed-in");
  assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), "");
  assert.equal(
    await page.evaluate(
      async () =>
        (await window.desktop.setupState()).settings.registeredHosts[0].observation.checkedAt,
    ),
    checkedAt,
  );
  const after = (await readFile(calls, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter(({ message, phase }) => !phase && message.operation === "inspect")
    .slice(before.length);
  assert.deepEqual(
    after.map(({ message }) => message.target),
    [{ kind: "sign-in", tool: "gh" }],
  );
  await updateScenario({
    facts: {
      tools: [
        { id: "git", state: "missing", signIn: "unknown" },
        { id: "gh", state: "missing", signIn: "unknown" },
      ],
    },
  });
  await card.getByRole("button", { name: "Reload gh", exact: true }).click();
  await expect(
    card.getByRole("button", { name: "Install & sign in gh", exact: true }),
  ).toBeVisible();
  await capture("1067/missing-gh");
});

test("Hosts gh device sign-in offers blocked fallbacks and preserves a changed clipboard on cancel", {
  skip: process.platform === "win32",
  timeout: deadline(30000),
}, async (context) => {
  const { app, card, capture, updateScenario } = await hostsFixture(context);
  await app.evaluate(({ shell, clipboard }) => {
    globalThis.githubOriginalCopy = clipboard.writeText;
    clipboard.writeText = async () => {
      throw new Error("fixture clipboard unavailable");
    };
    shell.openExternal = async () => {
      throw new Error("fixture browser unavailable");
    };
  });
  await updateScenario({ githubDevice: true });
  await card.getByRole("button", { name: "Sign in gh", exact: true }).click();
  const panel = card.getByRole("region", { name: "GitHub sign-in", exact: true });
  await expect(panel.getByText("Not copied", { exact: true })).toBeVisible();
  await expect(panel.getByText("Browser not opened", { exact: true })).toBeVisible();
  await assertGithubSignInLabel(card);
  await capture("1067/blocked");
  await app.evaluate(({ shell, clipboard }) => {
    clipboard.writeText = globalThis.githubOriginalCopy;
    shell.openExternal = async (url) => {
      globalThis.githubDeviceUrls.push(url);
    };
  });
  await panel.getByRole("button", { name: "Copy code", exact: true }).click();
  await panel.getByRole("button", { name: "Open GitHub", exact: true }).click();
  await expect(panel.getByText("✓ Copied", { exact: true })).toBeVisible();
  await expect(panel.getByText("✓ Browser opened", { exact: true })).toBeVisible();
  await app.evaluate(({ clipboard }) => clipboard.writeText("human changed clipboard"));
  await panel.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(panel).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Sign in gh", exact: true })).toBeEnabled();
  assert.equal(
    await app.evaluate(({ clipboard }) => clipboard.readText()),
    "human changed clipboard",
  );
});

test("Hosts gh device sign-in keeps the approved label through Install & sign in", {
  skip: process.platform === "win32",
  timeout: deadline(30000),
}, async (context) => {
  const missing = {
    tools: [
      { id: "git", state: "missing", signIn: "unknown" },
      { id: "gh", state: "missing", signIn: "unknown" },
    ],
  };
  const { card, recipeCalls, capture, updateScenario } = await hostsFixture(context);
  await updateScenario({ facts: missing });
  await card.getByRole("button", { name: "Reload gh", exact: true }).click();
  await expect(
    card.getByRole("button", { name: "Install & sign in gh", exact: true }),
  ).toBeVisible();
  await expect(card.locator(".host-check-name").filter({ hasText: /^GitHub CLI$/u })).toHaveCount(
    1,
  );
  await updateScenario({
    facts: { tools: [missing.tools[0], { id: "gh", state: "ready", signIn: "signed-out" }] },
    githubDevice: true,
  });
  await card.getByRole("button", { name: "Install & sign in gh", exact: true }).click();
  const panel = card.getByRole("region", { name: "GitHub sign-in", exact: true });
  await expect(panel.getByText("ABCD-1234", { exact: true })).toBeVisible();
  await assertGithubSignInLabel(card);
  await expect(panel.getByRole("button", { name: "▸ Terminal" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  const toolRow = card
    .locator(".host-check-name")
    .filter({ hasText: /^GitHub CLI$/u })
    .locator("..");
  await expect(toolRow.getByText("Pass · Installed", { exact: true })).toBeVisible();
  await expect(toolRow.getByText("Not found", { exact: true })).toHaveCount(0);
  await expect(
    toolRow.getByRole("button", { name: "Install & sign in gh", exact: true }),
  ).toHaveCount(0);
  await capture("1067/install-waiting");
  const commands = (await readFile(recipeCalls, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(commands[0], ["/usr/bin/sudo", "/usr/bin/apt-get", "update"]);
  assert.deepEqual(commands.at(-2).slice(0, 3), ["gh", "auth", "login"]);
  assert.deepEqual(commands.at(-1), ["gh", "auth", "setup-git", "--hostname", "github.com"]);
  await updateScenario({
    githubDevice: true,
    recipeExit: 0,
    facts: { tools: [missing.tools[0], { id: "gh", state: "ready", signIn: "signed-in" }] },
  });
  await expect(panel).toHaveCount(0);
  await expect(card.getByText("Pass · Signed in", { exact: true })).toBeVisible();
  await assertGithubSignInLabel(card);
  await expect(card.locator(".host-check-name").filter({ hasText: /^GitHub CLI$/u })).toHaveCount(
    1,
  );
  await expect(toolRow.getByText("Pass · Installed", { exact: true })).toBeVisible();
  await capture("1067/install-signed-in");
});

test("Hosts gh device sign-in leaves a failed install missing despite device output", {
  skip: process.platform === "win32",
  timeout: deadline(30000),
}, async (context) => {
  const { card, updateScenario } = await hostsFixture(context);
  const facts = {
    tools: [
      { id: "git", state: "missing", signIn: "unknown" },
      { id: "gh", state: "missing", signIn: "unknown" },
    ],
  };
  await updateScenario({ facts });
  await card.getByRole("button", { name: "Reload gh", exact: true }).click();
  await updateScenario({ facts, githubDevice: true });
  await card.getByRole("button", { name: "Install & sign in gh", exact: true }).click();
  const panel = card.getByRole("region", { name: "GitHub sign-in", exact: true });
  await expect(panel.getByText("ABCD-1234", { exact: true })).toBeVisible();
  // Even a device code cannot establish installation when the scoped check says missing.
  const toolRow = card
    .locator(".host-check-name")
    .filter({ hasText: /^GitHub CLI$/u })
    .locator("..");
  await expect(toolRow.getByText("Not found", { exact: true })).toBeVisible();
  await updateScenario({ facts, githubDevice: true, recipeExit: 23 });
  await expect(panel.getByText("Failed · Exit 23", { exact: true })).toBeVisible();
  await expect(toolRow.getByText("Not found", { exact: true })).toBeVisible();
  await expect(toolRow.getByText("Pass · Installed", { exact: true })).toHaveCount(0);
});

test("Hosts real OpenSSH client shows a visible trust dialog for a disposable loopback sshd", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const fixture = await require("./real-ssh-fixture.js").realSshFixture(context);
  if (!fixture) return;
  // start:fresh may have no same-revision remote catalog. That local failure
  // must not replace the explicit unknown-key observation before the click.
  const metadata = path.resolve("build/build-metadata.json");
  const previous = await readFile(metadata);
  fixtureCleanup(context).apps.push(() => writeFile(metadata, previous));
  await writeFile(
    metadata,
    JSON.stringify({ ...JSON.parse(previous), remoteHostsAvailable: false }),
  );
  const app = await launchApp(context, { fixture: "empty-board", env: { PATH: fixture.bin } });
  const page = await boardPage(app);
  await evaluateSettings(page, async () => {
    await window.desktop.hosts({ action: "add", host: "loopback-fixture", codeFolder: "/code" });
    await window.desktop.hosts({
      action: "preflight",
      host: "loopback-fixture",
      codeFolder: "/code",
    });
  });
  const settings = await openSettingsScreen(page, "hosts");
  const card = settings.getByRole("region", { name: "loopback-fixture", exact: true });
  await expect(card.getByText("Host key not trusted", { exact: true }).first()).toBeVisible();
  await expect(card.locator(".host-check-row")).toHaveCount(1);
  await card.getByRole("button", { name: "Trust host key…", exact: true }).click();
  const dialog = await confirmationPage(app, "Trust host key?");
  await expect(dialog.getByRole("heading", { name: "Trust host key?", exact: true })).toBeVisible();
  await expect(dialog.getByText(`[127.0.0.1]:${fixture.port}`, { exact: true })).toBeVisible();
  assert.equal(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().some(
        (window) =>
          window.isVisible() &&
          window.webContents.getURL() === "app://confirmation/confirmation.html" &&
          window.getParentWindow()?.webContents.getURL() === "app://bundle/settings.html",
      ),
    ),
    true,
  );
  await dialog.getByRole("button", { name: "Trust host key", exact: true }).click();
  // With all authentication disabled, OpenSSH saves the explicitly accepted key
  // then the normal first check reports the authentication refusal. OpenSSH uses an
  // empty method list here (Permission denied ()), which retains the existing
  // conservative unreachable classification.
  await expect(card.getByText("Host unreachable", { exact: true }).first()).toBeVisible();
  assert.ok((await readFile(fixture.knownHosts, "utf8")).includes("ssh-ed25519"));
  await expect(card.getByText("Platform", { exact: true })).toBeVisible();
});

test("Hosts shows a fixed trust failure when askpass refuses an unrecognized prompt", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, card, updateScenario, knownHosts } = await hostsFixture(context, false, {
    sshFailure: "unknown",
  });
  await updateScenario({ sshFailure: "unknown", badPrompt: "Password: FIXTURE_PRIVATE_PROMPT" });
  await card.getByRole("button", { name: "Trust host key…", exact: true }).click();
  const ssh = card
    .locator(".host-check-row")
    .filter({ has: page.getByText("SSH", { exact: true }) });
  await expect(
    ssh.getByText("Unable to trust host key · askpass-prompt-rejected", { exact: true }),
  ).toBeVisible();
  await expect(ssh.getByText("Host key not trusted", { exact: true })).toBeVisible();
  await expect(card).not.toContainText("FIXTURE_PRIVATE_PROMPT");
  await captureHosts(app, page, "1259/trust-failed");
  for (const dialog of app
    .windows()
    .filter((window) => window.url() === "app://confirmation/confirmation.html"))
    await expect(dialog.getByRole("heading", { name: "Trust host key?", exact: true })).toHaveCount(
      0,
    );
  assert.equal(await readFile(knownHosts, "utf8"), "");
  await expect(card.getByRole("button", { name: "Trust host key…", exact: true })).toBeEnabled();
});

test("Hosts reports dialog-unavailable when native trust presentation fails", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, page, card, knownHosts } = await hostsFixture(context, false, {
    sshFailure: "unknown",
  });
  await app.evaluate(({ app }) => {
    const failPresentation = (_event, window) => {
      if (window.getParentWindow()?.webContents.getURL() !== "app://bundle/settings.html") return;
      app.removeListener("browser-window-created", failPresentation);
      window.show = () => {
        throw new Error("Fixture native presentation failure");
      };
    };
    app.on("browser-window-created", failPresentation);
  });
  await card.getByRole("button", { name: "Trust host key…", exact: true }).click();
  const ssh = card
    .locator(".host-check-row")
    .filter({ has: page.getByText("SSH", { exact: true }) });
  await expect(
    ssh.getByText("Unable to trust host key · dialog-unavailable", { exact: true }),
  ).toBeVisible();
  await expect(card).not.toContainText("Fixture native presentation failure");
  await expect(card.getByRole("button", { name: "Trust host key…", exact: true })).toBeEnabled();
  assert.equal(await readFile(knownHosts, "utf8"), "");
});

test("data views: host enrollment and removal update the open Agents machine picker", {
  timeout: deadline(60_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "repository" });
  // This cross-platform view regression exercises the real commands and stores
  // with an in-process fixture transport, rather than a POSIX-only SSH script.
  await app.evaluate(({ app }) => {
    const load = process
      .getBuiltinModule("node:module")
      .createRequire(app.getAppPath() + "/package.json");
    const services = load("./build/main/setup/hosts.js");
    const original = services.hostsForStore;
    services.hostsForStore = (...args) => {
      const owner = original(...args);
      owner.profile = undefined;
      owner.execute = async (_host, request) => ({
        ok: true,
        facts: {
          codeFolder: request.codeFolder,
          version: app.getVersion(),
          sessions: 0,
          cores: 1,
          load: [0, 0, 0],
          memoryTotal: 8000,
          memoryAvailable: 4000,
          agents: [],
        },
      });
      return owner;
    };
  });
  const board = await boardPage(app);
  const page = await openSettingsScreen(board, "hosts");
  const navigation = page.getByRole("navigation", { name: "Settings sections" });
  await navigation.getByRole("button", { name: "Hosts", exact: true }).click();
  await page.evaluate(() =>
    window.desktop.hosts({
      action: "add",
      host: "fixture-cloud",
      codeFolder: "/home/fixture/code",
    }),
  );
  await board.evaluate(() => window.desktop.appMenu.execute("new-window"));
  let observer;
  await expect
    .poll(() => {
      observer = app
        .windows()
        .find((candidate) => candidate !== board && candidate.url() === "app://bundle/index.html");
      return Boolean(observer);
    })
    .toBe(true);
  await expect(
    observer.getByRole("button", { name: "Actions for Main checkout", exact: true }),
  ).toBeVisible();
  assert.equal(await openSettingsScreen(observer, "agents"), page);
  await page.getByRole("tab", { name: "Machines", exact: true }).click();
  const picker = page.getByRole("combobox", { name: "Machine" });
  await expect(picker.getByRole("option", { name: "fixture-cloud", exact: true })).toHaveCount(1);
  await page.evaluate(() => window.desktop.hosts({ action: "remove", host: "fixture-cloud" }));
  await expect(picker.getByRole("option", { name: "fixture-cloud", exact: true })).toHaveCount(0);
  await navigation.getByRole("button", { name: "Hosts", exact: true }).click();
  await page.getByRole("button", { name: "Add host", exact: true }).click();
  await page.getByRole("textbox", { name: "SSH host", exact: true }).fill("fixture-cloud");
  await page.getByRole("textbox", { name: "Code folder", exact: true }).fill("/home/fixture/code");
  await page.getByRole("button", { name: "Add host", exact: true }).click();
  await expect(page.getByRole("region", { name: "fixture-cloud", exact: true })).toBeVisible();
  await navigation.getByRole("button", { name: "Agents", exact: true }).click();
  await page.getByRole("tab", { name: "Machines", exact: true }).click();
  await expect(picker.getByRole("option", { name: "fixture-cloud", exact: true })).toHaveCount(1);
  await picker.selectOption("host:fixture-cloud");
  await page.evaluate(() => window.desktop.hosts({ action: "remove", host: "fixture-cloud" }));
  await expect(picker).toHaveValue("local");
  await expect(picker.getByRole("option", { name: "fixture-cloud", exact: true })).toHaveCount(0);
});

test("Hosts status classification stays consistent with sealed catalog omission", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { board, page, card, navigation, capture, calls, settleSidebar } = await hostsFixture(
    context,
    false,
    {},
    { trackSidebar: true },
  );
  // Refresh/configure can replace the shared promise while older reads still run.
  // Drain all enrollment reads before sealing the catalog and measuring navigation.
  await expect(card.locator("time")).toBeVisible();
  await expect(card.getByRole("button", { name: "Check capabilities", exact: true })).toBeEnabled();
  await page.evaluate(() => window.desktop.hosts({ action: "locations" }));
  await settleSidebar();
  const settled = await readFile(calls, "utf8");
  await board.evaluate(() => window.desktop.sidebarInventory());
  assert.equal(
    await readFile(calls, "utf8"),
    settled,
    "Successful empty worktree inventory is cached before navigation",
  );
  const metadata = path.resolve("build/build-metadata.json");
  const previous = await readFile(metadata);
  fixtureCleanup(context).apps.push(() => writeFile(metadata, previous));
  await writeFile(
    metadata,
    JSON.stringify({ ...JSON.parse(previous), remoteHostsAvailable: false }),
  );
  // Explicit checks below also invalidate sidebar worktree discovery. Keep all
  // daemon capability and repository checks in the catalog-omission assertion.
  const checkCalls = async () =>
    (await readFile(calls, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter(({ message }) => message.type === "manage" && message.operation !== "list-worktrees");
  const before = await checkCalls();
  const beforeOpening = await readFile(calls, "utf8");
  await navigation.getByRole("button", { name: "General", exact: true }).click();
  await navigation.getByRole("button", { name: "Hosts", exact: true }).click();
  const expand = card.locator(".host-expand");
  await expect(expand).toBeVisible();
  if ((await expand.getAttribute("aria-expanded")) === "false") await expand.click();
  await expect(
    page.getByText("This build has no remote host support", { exact: true }),
  ).toHaveCount(1);
  assert.equal(
    await readFile(calls, "utf8"),
    beforeOpening,
    "Opening Hosts reads only local build and saved state",
  );
  const unavailable = card
    .locator(".host-check-row")
    .filter({ hasText: "Remote daemon" })
    .locator(".host-status");
  await expect(unavailable).toContainText("Unavailable in this build");
  await expect(unavailable).toHaveClass(/host-neutral/u);
  await expect(card.getByText("Needs you", { exact: true })).toHaveCount(0);
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await expect(card.locator(".host-checks")).toHaveAttribute("aria-busy", "false");
  await expect(unavailable).toHaveClass(/host-neutral/u);
  await expect(card.locator(".host-fail")).toHaveCount(0);
  await expect(card.locator(".host-check-row").filter({ hasText: "forge.test" })).toContainText(
    "Not checked",
  );
  await capture("1131/sealed-omission");
  await card.getByRole("button", { name: "Reload Remote daemon", exact: true }).click();
  await expect(unavailable).toContainText("Unavailable in this build");
  await expect(card.locator(".host-check-row[aria-busy=true]")).toHaveCount(0);
  await navigation.getByRole("button", { name: "General", exact: true }).click();
  await navigation.getByRole("button", { name: "Hosts", exact: true }).click();
  await expect(expand).toBeVisible();
  if ((await expand.getAttribute("aria-expanded")) === "false") await expand.click();
  await expect(unavailable).toHaveClass(/host-neutral/u);
  await expect(card.getByText("Needs you", { exact: true })).toHaveCount(0);
  assert.deepEqual(
    await checkCalls(),
    before,
    "Without a catalog no daemon capability or repository check is dispatched",
  );
});

test("Hosts status classification preserves transport failures with a fixture catalog", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { page, card, navigation, capture, updateScenario } = await hostsFixture(context);
  for (const [transportFailure, reason] of [
    ["exit", "unreachable"],
    ["protocol", "version-mismatch"],
  ]) {
    await updateScenario({ transportFailure });
    await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
    await expect(card.locator(".host-checks")).toHaveAttribute("aria-busy", "false");
    const state = await page.evaluate(() => window.desktop.hosts({ action: "list" }));
    assert.equal(state.hosts[0].observation.preflight.result.reason, reason);
    await expect(
      card
        .locator(".host-check-row")
        .filter({ hasText: "Remote daemon" })
        .locator(".host-status > span:last-child"),
    ).toHaveText(reason === "unreachable" ? "Host unreachable" : "Host version mismatch");
    assert.ok(
      state.hosts[0].observation.preflight.repositories.every(
        (repo) => repo.origin.state === "not-checked",
      ),
    );
    await expect(card.getByText("Unavailable in this build", { exact: true })).toHaveCount(0);
    await expect(card.getByText("Needs you", { exact: true })).toBeVisible();
    await expect(card.locator(".host-check-row").filter({ hasText: "Code folder" })).toContainText(
      "Not checked",
    );
    await card.getByRole("button", { name: "Reload Remote daemon", exact: true }).click();
    await expect(card.locator(".host-check-row[aria-busy=true]")).toHaveCount(0);
    const reloaded = await page.evaluate(() => window.desktop.hosts({ action: "list" }));
    assert.equal(reloaded.hosts[0].observation.preflight.result.reason, reason);
    await navigation.getByRole("button", { name: "General", exact: true }).click();
    await navigation.getByRole("button", { name: "Hosts", exact: true }).click();
    await expect(card.getByText("Unavailable in this build", { exact: true })).toHaveCount(0);
    await expect(card.locator(".host-expand")).toBeVisible();
    if ((await card.locator(".host-expand").getAttribute("aria-expanded")) === "false")
      await card.locator(".host-expand").click();
    await expect(
      card
        .locator(".host-check-row")
        .filter({ hasText: "Remote daemon" })
        .locator(".host-status > span:last-child"),
    ).toHaveText(reason === "unreachable" ? "Host unreachable" : "Host version mismatch");
    if (transportFailure === "exit") await capture("1131/daemon-exit");
  }
});

test("Hosts row reloads recover daemon state without inventing capability passes", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { page, card, navigation, capture, updateScenario } = await hostsFixture(context);
  const ready = {
    facts: {
      tools: [
        { id: "git", state: "ready", signIn: "unknown" },
        { id: "gh", state: "ready", signIn: "signed-in" },
      ],
      agents: [
        { id: "claude", state: "ready", signIn: "signed-in" },
        { id: "codex", state: "ready", signIn: "signed-in" },
      ],
      folder: { state: "pass" },
    },
    checkout: "clean",
  };
  const registration = () =>
    page.evaluate(async () => (await window.desktop.setupState()).settings.registeredHosts[0]);
  const row = (name) =>
    card.locator(".host-check-row").filter({
      has: page.getByRole("button", { name: `Reload ${name}`, exact: true }),
    });
  await updateScenario(ready);
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await expect(card.getByText("Ready", { exact: true })).toBeVisible();
  const checkedAt = (await registration()).observation.checkedAt;
  await updateScenario({ transportFailure: "exit" });
  await card.getByRole("button", { name: "Reload SSH", exact: true }).click();
  await expect(card.locator(".host-check-row[aria-busy=true]")).toHaveCount(0);
  await expect(row("Remote daemon").locator(".host-status > span:last-child")).toHaveText(
    "Host unreachable",
  );
  await expect(row("SSH")).toContainText("Pass · Host key trusted");
  assert.equal((await registration()).observation.preflight.result.ok, false);
  await capture("1131/ssh-daemon-failure");

  // Even a fixture returning full ready facts for a scoped read cannot make
  // unrun dependent rows pass during recovery.
  await updateScenario(ready);
  await card.getByRole("button", { name: "Reload Remote daemon", exact: true }).click();
  await expect(card.locator(".host-check-row[aria-busy=true]")).toHaveCount(0);
  const recovered = await registration();
  assert.equal(recovered.observation.preflight.result.ok, true);
  assert.equal(recovered.observation.checkedAt, checkedAt);
  assert.equal(recovered.observation.preflight.result.facts.tools, undefined);
  assert.deepEqual(recovered.observation.preflight.result.facts.agents, []);
  for (const name of ["SSH", "Platform", "Remote daemon"])
    await expect(row(name)).toContainText("Pass");
  for (const name of ["Code folder", "git / gh", "Agents"])
    await expect(
      card.locator(".host-check-row").filter({ has: page.getByText(name, { exact: true }) }),
    ).toContainText("Not checked");
  await expect(card.getByText("Host unreachable", { exact: true })).toHaveCount(0);
  await expect(card.getByText("Needs you", { exact: true })).toHaveCount(0);
  await expect(card.getByText("Ready", { exact: true })).toHaveCount(0);
  await navigation.getByRole("button", { name: "General", exact: true }).click();
  await navigation.getByRole("button", { name: "Hosts", exact: true }).click();
  assert.deepEqual(await registration(), recovered);
  await card.getByRole("button", { name: "Expand fixture-cloud", exact: true }).click();
  await expect(card.getByText("Needs you", { exact: true })).toHaveCount(0);
  await expect(card.getByText("Ready", { exact: true })).toHaveCount(0);
  await capture("1131/daemon-recovery");
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await expect(card.getByText("Ready", { exact: true })).toBeVisible();
});

test("Hosts capability checks share one SSH connection and hosts finish independently", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { page, app, calls, updateScenario } = await hostsFixture(context);
  const rows = async () =>
    (await readFile(calls, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const check = (host) =>
    page.evaluate(
      (host) =>
        window.desktop.hosts({ action: "preflight", host, codeFolder: "/remote/account/foom" }),
      host,
    );
  await updateScenario({ facts: { tools: [{ id: "git", state: "ready", signIn: "unknown" }] } });
  const repositories = await page.evaluate(
    async () => (await window.desktop.workspace()).repositories,
  );
  const measure = async (mode) => {
    const before = (await rows()).length;
    const measured = await app.evaluate(
      async ({ app }, { repositories, mode }) => {
        const load = process
          .getBuiltinModule("node:module")
          .createRequire(app.getAppPath() + "/package.json");
        const { Hosts } = load("./build/main/setup/hosts.js");
        const { DEFAULT_SETTINGS } = load("./build/main/setup/settings.js");
        const { remoteManagement } = load("./build/main/terminals/remote-transport.js");
        let settings = {
          ...DEFAULT_SETTINGS,
          agents: {
            claude: false,
            codex: false,
            agy: false,
            copilot: false,
            opencode: false,
            pi: false,
          },
          registeredHosts: [{ host: "other-cloud", codeFolder: "/remote/account/foom" }],
        };
        const store = {
          get: () => settings,
          update: async (patch) => {
            settings = { ...settings, ...patch };
            return settings;
          },
        };
        // Reconstruct the old per-request transport with the same checks/fixture.
        // A separate alias excludes the app's ordinary sidebar inventory reads.
        const execute =
          mode === "before"
            ? (host, request) => remoteManagement({ host }, app.getVersion(), request)
            : undefined;
        const hosts = new Hosts(
          store,
          () => repositories,
          app.getVersion(),
          execute,
          "f".repeat(32),
        );
        const started = performance.now();
        try {
          const state = await hosts.action({
            action: "preflight",
            host: "other-cloud",
            codeFolder: "/remote/account/foom",
          });
          return {
            elapsedMs: performance.now() - started,
            repositories: state.preflight.repositories.length,
          };
        } finally {
          hosts.dispose();
        }
      },
      { repositories, mode },
    );
    const requests = (await rows()).slice(before).filter(({ host }) => host === "other-cloud");
    const sshConnections = requests.filter(({ message }) => message.type === "ssh").length;
    assert.equal(measured.repositories, repositories.length);
    assert.equal(
      sshConnections,
      mode === "before" ? (process.platform === "linux" ? 7 : 6) + 4 * repositories.length : 1,
    );
    assert.equal(
      requests.filter(({ message }) => message.operation === "origin").length,
      repositories.length,
    );
    assert.equal(
      requests.filter(({ message }) => message.operation === "repository").length,
      repositories.length,
    );
    assert.equal(requests.filter(({ message }) => message.type === "inventory").length, 1);
    assert.equal(
      requests.filter(({ message }) => message.operation === "list-worktrees").length,
      1,
    );
    context.diagnostic(JSON.stringify({ mode, ...measured, sshConnections }));
  };
  await measure("before");
  await measure("after");
  const extra = await mkdtemp(path.join(tmpdir(), "hosts-batch-repositories-"));
  removeAfterApps(context, extra);
  for (let index = 0; index < 2; index++) {
    const repository = path.join(extra, `project-${index}`);
    await mkdir(repository);
    gitSync(["init", "-q", "-b", "main"], { cwd: repository });
    gitSync(["remote", "add", "origin", `git@forge.test:team/project-${index}.git`], {
      cwd: repository,
    });
    repositories.push({ path: repository, name: `project-${index}` });
  }
  await measure("before");
  await measure("after");
  await updateScenario({ hold: "inspect", holdHost: "fixture-cloud" });
  await page.evaluate(() => {
    window.hostChecks = {};
    for (const host of ["fixture-cloud", "other-cloud", "offline-cloud"])
      window.desktop
        .hosts({ action: "draft-preflight", host, codeFolder: "/remote/account/foom" })
        .then((state) => {
          window.hostChecks[host] = state;
        });
  });
  await expect
    .poll(async () =>
      (await rows()).some(({ host, phase }) => host === "fixture-cloud" && phase === "held"),
    )
    .toBe(true);
  await expect
    .poll(() => page.evaluate(() => Object.keys(window.hostChecks).sort()))
    .toEqual(["offline-cloud", "other-cloud"]);
  const state = await page.evaluate(() => window.desktop.hosts({ action: "progress" }));
  assert.equal(state.progress.length, 1);
  assert.equal(state.progress[0].host, "fixture-cloud");
  assert.equal(
    await page.evaluate(() => window.hostChecks["offline-cloud"].preflight.result.reason),
    "unreachable",
  );
  await updateScenario({});
  await expect.poll(() => page.evaluate(() => !!window.hostChecks["fixture-cloud"])).toBe(true);
  await updateScenario({ compatibleBuild: true, oldCheckConnection: true });
  assert.equal((await check("fixture-cloud")).preflight.result.reason, "version-mismatch");
  await quitAndWait(app, () => app.evaluate(({ app }) => app.quit()));
});

test("Hosts shows a fixed SSH failure when the client disconnects after discovery", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { page, card, updateScenario } = await hostsFixture(context);
  await updateScenario({ lateClientFailure: true });
  await card.getByRole("button", { name: "Check capabilities", exact: true }).click();
  await expect(
    card.locator(".host-check-row").getByText("Host unreachable", { exact: true }),
  ).toBeVisible();
  await expect(card.getByRole("region", { name: "Host check output" })).toHaveCount(0);
  const state = await page.evaluate(() => window.desktop.hosts({ action: "list" }));
  assert.equal(state.hosts[0].observation.preflight.result.reason, "unreachable");
  assert.ok(!JSON.stringify(state).includes("fixture client connection reset"));
});
