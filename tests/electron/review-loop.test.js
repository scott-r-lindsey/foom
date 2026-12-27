const { evidencePath } = require("../helpers/evidence.js");
const { sizeTileBoard } = require("./tile-fixture.js");
const { launchTrustedParent } = require("./agent-fixture.js");
const { test } = require("./test-shard.js");
const assert = require("node:assert/strict");
const path = require("node:path");
const { mkdtemp } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { gitSync: isolatedGit } = require("../helpers/git.js");
const { FAKE_GH } = require("../helpers/forge-cli.js");
const { deadline, expect } = require("./test-policy.js");
const { waitForFixtureRecord } = require("./fixture-records.js");
const {
  evaluateSettings,
  FAKE_ORCHESTRATED_CLAUDE,
  boardPage,
  confirmationPage,
  approvalPage,
  clickApproval,
  launchApp,
  quitAndWait,
  removeAfterApps,
  createMemoryFixture,
  assertAccessible,
} = require("./harness.js");

// Each child waits on a fixture-owned file outside the checkout. No terminal input
// drives the loop. Launch/resume argv, handoffs, hooks and process exits drive it.
const REVIEW_AGENT =
  FAKE_ORCHESTRATED_CLAUDE.replace(
    'const isChild = path.basename(process.cwd()).startsWith("child-");',
    `const isChild = path.basename(process.cwd()).startsWith("child-") || path.basename(process.cwd()).startsWith("review-");
if (isChild) {
  const fs = require("node:fs");
  const reviewer = args.some(arg => arg.includes("Review PR #340"));
  const resumed = args.includes("--resume");
  const step = reviewer ? (fs.existsSync(path.join(process.env.TEST_REVIEW_ROOT, "review-1.finished")) ? "review-2" : "review-1") : resumed ? "fix" : "build";
  record(step, JSON.stringify({ args, controlUrl: process.env.FOOM_CONTROL_URL, controlToken: process.env.FOOM_CONTROL_TOKEN, instanceId: process.env.FOOM_CONTROL_INSTANCE }));
  let parentReplied = false;
  process.stdin.on("data", () => {
    if (process.env.TEST_REVIEW_BLOCK === "1" && step === "build") {
      parentReplied = true;
      record("parent-replied", "received");
    } else if (process.env.TEST_REVIEW_ALLOW_INPUT === "1" && step === "build") { record("prompt-received", "delivered");
    } else { record("unexpected-input", "PTY input received"); process.exit(2); }
  });
  const fixtureError = error => { record("fixture-error", error instanceof Error ? error.message : String(error)); process.exit(2); };
  process.on("uncaughtException", fixtureError);
  process.on("unhandledRejection", fixtureError);
  if (process.env.TEST_REVIEW_READY_URL) {
    fetch(process.env.TEST_REVIEW_READY_URL + "/" + step, { method: "POST" })
      .then(response => { if (response.status !== 204) throw new Error("Fixture readiness rejected"); })
      .catch(fixtureError);
  }
  if (process.env.TEST_REVIEW_OUTPUT === "1") {
    const outputGate = path.join(process.env.TEST_REVIEW_ROOT, "output.go");
    let bytes = 0;
    let draining = false;
    setInterval(() => {
      if (draining || !fs.existsSync(outputGate)) return;
      const chunk = "Fixture output line\\r\\n".repeat(1024);
      const previousBytes = bytes;
      bytes += Buffer.byteLength(chunk);
      if (!process.stdout.write(chunk)) { draining = true; process.stdout.once("drain", () => { draining = false; }); }
      if (previousBytes < 1024 * 1024 && bytes >= 1024 * 1024) {
        record("output-" + path.basename(process.cwd()), String(bytes));
      }
    }, 20);
  }
  const timer = setInterval(async () => {
    const file = path.join(process.env.TEST_REVIEW_ROOT, step + ".go");
    if (!fs.existsSync(file)) return;
    clearInterval(timer);
    const command = JSON.parse(fs.readFileSync(file, "utf8"));
    if (command.exitWithoutVerdict) process.exit(0);
    // A Stop observation independently rechecks the forge. In the handoff
    // scenarios use a working hook to capture the conversation without
    // queuing an idle read that the handoff's fresh read must supersede.
    const event = process.env.TEST_REVIEW_HANDOFF_DRIVEN === "1" ? "UserPromptSubmit" : "Stop";
    const hook = await fetch(process.env.FOOM_HOOK_URL, { method: "POST", headers: { Authorization: process.env.FOOM_TOKEN, "X-Foom-Session": process.env.FOOM_SESSION, "X-Foom-Event": event, "X-Foom-Channel": "lifecycle", "X-Foom-Sequence": "1", "Content-Type": "application/json" }, body: JSON.stringify({ session_id: reviewer ? "review-" + step : "author-conversation", hook_event_name: event }) });
    if (hook.status !== 204) { record("hook-error", String(hook.status)); process.exit(2); }
    if (event === "Stop") record(step + "-stop", "accepted");
    if (command.edit) fs.writeFileSync("reviewer-edit.txt", "must escalate");
    fs.writeFileSync(path.join(process.env.TEST_REVIEW_ROOT, step + ".finished"), "finished");
    const send = () => fetch(process.env.FOOM_CONTROL_URL, { method: "POST", headers: { Authorization: "Bearer " + process.env.FOOM_CONTROL_TOKEN, "Content-Type": "application/json" }, body: JSON.stringify({ version: 1, instanceId: process.env.FOOM_CONTROL_INSTANCE, method: "handoff", params: { status: command.status ?? "done", summary: "Fixture " + step, idempotencyKey: step, ...(command.review ? { review: command.review } : {}) } }) });
    let response;
    for (let attempt = 0; attempt < 12; attempt++) {
      response = await send();
      if (response.status === 200) break;
      const body = await response.json();
      if (body.error !== "capacity") break;
      // The same author ID retains the existing one-report-per-ten-second limit.
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    if (response.status !== 200) { record("handoff-error", String(response.status)); process.exit(2); }
    if (command.status === "blocked") {
      const blockedAt = Date.now();
      const resumeTimer = setInterval(async () => {
        if (!parentReplied || !fs.existsSync(path.join(process.env.TEST_REVIEW_ROOT, "resume.go"))) return;
        clearInterval(resumeTimer);
        // Reuse the bounded handoff interval; never bypass production rate limits.
        await new Promise(resolve => setTimeout(resolve, Math.max(0, 10000 - (Date.now() - blockedAt))));
        record("unblocked", "done");
        const response = await fetch(process.env.FOOM_CONTROL_URL, { method: "POST", headers: { Authorization: "Bearer " + process.env.FOOM_CONTROL_TOKEN, "Content-Type": "application/json" }, body: JSON.stringify({ version: 1, instanceId: process.env.FOOM_CONTROL_INSTANCE, method: "handoff", params: { status: "done", summary: "Unblocked fixture build", idempotencyKey: "unblocked" } }) });
        if (response.status !== 200) { record("handoff-error", String(response.status)); process.exit(2); }
        // Remain interactive until the host stops the session.
      }, 50);
    }
    // Successful handoffs never exit this fixture; Foom owns termination.
  }, 50);
  return;
}`,
  ) +
  `
if (process.env.TEST_REVIEW_RESTORE === "1") {
  fetch(process.env.FOOM_HOOK_URL, { method: "POST", headers: { Authorization: process.env.FOOM_TOKEN, "X-Foom-Session": process.env.FOOM_SESSION, "X-Foom-Event": "Stop", "X-Foom-Channel": "lifecycle", "X-Foom-Sequence": "1", "Content-Type": "application/json" }, body: JSON.stringify({session_id: "parent-conversation", hook_event_name: "Stop"}) }).catch(error => { throw error; });
}
`;

async function reviewReadiness(context, mark) {
  const { randomUUID } = require("node:crypto");
  const { EventEmitter, once } = require("node:events");
  const { createServer } = require("node:http");
  const events = new EventEmitter();
  const ready = new Set();
  const prefix = "/" + randomUUID();
  const steps = new Set(["build", "review-1", "fix", "review-2"]);
  const server = createServer((request, response) => {
    const step = request.url?.startsWith(prefix + "/") && request.url.slice(prefix.length + 1);
    if (request.method !== "POST" || !steps.has(step)) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(204, { Connection: "close" }).end();
    mark("readiness POST received", step);
    ready.add(step);
    events.emit(step);
  });
  context.after(() => {
    server.close();
    server.closeAllConnections();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening", { signal: context.signal });
  return {
    url: `http://127.0.0.1:${server.address().port}${prefix}`,
    async wait(step) {
      // The resumed author shares the original handoff's ten-second rate limit.
      // Allow that interval before budgeting the second reviewer's startup.
      const timeout = deadline(step === "review-2" ? 20_000 : 10_000);
      if (!ready.has(step))
        await once(events, step, {
          signal: AbortSignal.any([context.signal, AbortSignal.timeout(timeout)]),
        });
    },
  };
}

async function installReviewFixture(app, repository, reuseInspections) {
  await app.evaluate(
    (_, { directory, repository, fixture }) => {
      const { realpathSync } = process.getBuiltinModule("node:fs");
      const canonical = realpathSync(repository);
      const load = process.getBuiltinModule("node:module").createRequire(directory + "/trace.cjs");
      const { ForgeTracking } = load("./forge-tracking.js");
      const { ReviewLoops } = load("./review-loops.js");
      const { ReviewEffects } = load("./review-effects.js");
      const events = { checkout: [], review: [] };
      const dropped = { checkout: 0, review: 0 };
      let span = 0;
      const record = (event, details = {}) => {
        // A burst of checkout inspections must not evict the launch milestones.
        const group = event.startsWith("checkout inspection") ? "checkout" : "review";
        const buffer = events[group];
        if (buffer.length === 256) {
          buffer.shift();
          dropped[group]++;
        }
        buffer.push({ at: Date.now(), event, ...details });
      };
      globalThis.reviewTimeline = () => ({
        events: [...events.checkout, ...events.review].sort((a, b) => a.at - b.at),
        dropped,
      });

      // Observe the existing promise. In particular, return it unchanged to the caller.
      const observe = (target, method, event, details, outcome = () => ({})) => {
        const original = target[method];
        target[method] = function (...args) {
          const data = details(...args);
          if (!data) return original.apply(this, args);
          const id = ++span;
          record(event + " start", { id, ...data });
          let result;
          try {
            result = original.apply(this, args);
          } catch (error) {
            record(event + " rejected", { id });
            throw error;
          }
          void result.then(
            (value) => record(event + " end", { id, ...outcome(value) }),
            () => record(event + " rejected", { id }),
          );
          return result;
        };
      };
      const checkout = (entry) =>
        entry?.repository === canonical
          ? { checkout: entry.branch, refresh: entry.refresh, sampled: entry.sampledRefresh }
          : null;
      const forge = ForgeTracking.prototype;
      observe(forge, "inspect", "checkout inspection", checkout, (remote) => ({
        available: Boolean(remote),
      }));
      // Trace actual inspections, excluding the fixture's reused samples.
      if (fixture) forge.inspect = load(fixture).reviewFixtureInspection(forge.inspect, canonical);
      const recheck = forge.recheck;
      forge.recheck = function (path) {
        const entry = this.entries.get(path);
        const before = entry?.refresh;
        const result = recheck.call(this, path);
        const data = checkout(entry);
        if (data && data.refresh !== before) record("checks refresh requested", data);
        return result;
      };
      let tracker;
      globalThis.retainedReviewsSettled = (paths) =>
        paths.every((path) => {
          const entry = tracker?.entries.get(path);
          return (
            entry?.available &&
            entry.sampledRefresh === entry.refresh &&
            tracker.readBoard(canonical, path)?.state === "CLOSED"
          );
        });
      const settleWaiters = forge.settleWaiters;
      forge.settleWaiters = function (entry) {
        if (entry.repository === canonical) tracker = this;
        const notified = settleWaiters.call(this, entry);
        const data = checkout(entry);
        if (data)
          record("checks sample published", {
            ...data,
            checks: entry.available ? (entry.pr?.requiredChecks ?? null) : null,
            notified,
          });
        return notified;
      };

      const loops = ReviewLoops.prototype;
      const checks = loops.checksForHandoff;
      loops.checksForHandoff = function (loop, head, seq, launching) {
        const value = checks.call(this, loop, head, seq, launching);
        record("review checks read", {
          round: loop.state.round,
          phase: loop.state.phase,
          launching: launching === true,
          accepted: value?.requiredChecks ?? null,
        });
        return value;
      };
      const launch = loops.launch;
      const loopHosts = new WeakSet();
      loops.launch = function (loop) {
        if (!loopHosts.has(this.host)) {
          loopHosts.add(this.host);
          observe(this.host, "save", "review save", () => ({}));
          observe(
            this.host,
            "step",
            "review launch request",
            (_author, reviewer) => ({ reviewer }),
            (id) => ({ started: id !== undefined }),
          );
        }
        return launch.call(this, loop);
      };
      const effects = ReviewEffects.prototype;
      observe(effects, "snapshot", "review snapshot", () => ({}));
      observe(
        effects,
        "stop",
        "review stop",
        () => ({}),
        (outcome) => ({ outcome }),
      );
      const step = effects.step;
      const effectHosts = new WeakSet();
      effects.step = function (...args) {
        if (!effectHosts.has(this.host)) {
          effectHosts.add(this.host);
          observe(
            this.host,
            "launch",
            "host launch",
            (_parent, _repo, _tree, _id, _agent, _prompt, options) =>
              options?.loop
                ? { round: options.loop.round, reviewer: options.reviewer === true }
                : null,
          );
        }
        return step.apply(this, args);
      };
    },
    {
      directory: path.resolve("build/main/control"),
      repository,
      fixture: reuseInspections ? require.resolve("./review-fixture.js") : undefined,
    },
  );
}

async function snapshotReviewTimeline(app) {
  const { setTimeout } = require("node:timers/promises");
  const timeout = new AbortController();
  try {
    return await Promise.race([
      app.evaluate(() => globalThis.reviewTimeline()).catch(() => ({ unavailable: "app closed" })),
      setTimeout(1000, { unavailable: "diagnostic read timed out" }, { signal: timeout.signal }),
    ]);
  } finally {
    timeout.abort();
  }
}

for (const scenario of [
  "clean",
  "fix",
  "cap",
  "skip-bound",
  "skip-unbound",
  "unbound-default",
  "edit",
  "no-verdict",
  "blocked",
  "red",
  "concurrent",
  "restored-unread",
  "restart-verdicts",
  "binding",
  "unresolved",
  "continue",
  "one-shot",
  "codex-bypass",
]) {
  test("owned child review loop: " + scenario, {
    timeout: deadline(90000),
    skip: process.platform === "win32" && "The fake agent is a POSIX script",
  }, async (context) => {
    const {
      chmod,
      mkdir,
      readFile,
      rename,
      stat,
      symlink,
      unlink,
      writeFile,
    } = require("node:fs/promises");
    const { existsSync } = require("node:fs");
    const fixtureEvents = [];
    const mark = (event, step) => fixtureEvents.push({ at: Date.now(), event, step });
    let readAppTimeline = async () => ({ unavailable: "app timeline not installed" });
    let credentialFile;
    let reportedTimeline = false;
    const reportTimeline = async (timeoutStep) => {
      if (reportedTimeline) return;
      reportedTimeline = true;
      const main = await readAppTimeline();
      const records = [];
      if (credentialFile) {
        for (const step of ["build", "review-1", "fix", "review-2"]) {
          const file = await stat(`${credentialFile}.${step}`).catch(() => undefined);
          if (file) records.push({ step, writtenAt: Math.round(file.mtimeMs) });
        }
      }
      const report = JSON.stringify({ scenario, timeoutStep, main, records, fixtureEvents });
      context.diagnostic(`Review timeline: ${report}`);
      if (timeoutStep) console.info(`Review timeline on timeout: ${report}`);
    };
    // Collect while the app and fixture files still exist, before harness cleanup.
    context.after(() => reportTimeline());
    const started = performance.now();
    const phase = (name) => {
      if (
        [
          "one-shot",
          "concurrent",
          "fix",
          "binding",
          "red",
          "codex-bypass",
          "restart-verdicts",
        ].includes(scenario)
      ) {
        // Node buffers context.diagnostic until the case finishes. Keep the
        // current phase in the job log even if the worker watchdog fires.
        console.info(
          `Review loop ${scenario} +${Math.round(performance.now() - started)}ms: ${name}`,
        );
      }
    };
    const root = await mkdtemp(
      scenario === "concurrent"
        ? path.join(
            process.env.FOOM_TEST_DISK_ROOT ?? path.resolve("test-results"),
            "foom-review-concurrent-",
          )
        : path.join(tmpdir(), "foom-forge-adopt-"),
    );
    removeAfterApps(context, root);
    // Keep durable review/control writes independent of concurrent build I/O.
    // The tmpfs profile still exercises real persistence across app restarts.
    const profile = await createMemoryFixture(context, "foom-review-profile-");
    const bin = path.join(root, "bin");
    const repo = path.join(root, "app");
    const home = path.join(root, "home");
    for (const directory of [bin, repo, home]) await mkdir(directory);
    await writeFile(path.join(bin, "claude"), REVIEW_AGENT);
    await writeFile(path.join(bin, "gh"), FAKE_GH);
    for (const name of ["claude", "gh"]) await chmod(path.join(bin, name), 0o755);
    if (scenario === "codex-bypass") {
      const codex = path.join(bin, "codex");
      await writeFile(
        codex,
        `#!/bin/sh
case "$1" in
  --version) echo 'codex-cli 0.172.0';;
  --help) echo '-c, --config <key=value>';;
  *) printf '%s\\n' "$@" > "$TEST_REVIEW_ROOT/codex-spawned";;
esac
`,
      );
      await chmod(codex, 0o755);
    }
    await symlink(process.execPath, path.join(bin, "node"));
    const git = (...args) =>
      isolatedGit(["-c", "user.name=Foom", "-c", "user.email=foom@example.com", ...args], {
        cwd: repo,
        encoding: "utf8",
      });
    git("init", "-q", "-b", "main");
    await writeFile(
      path.join(repo, ".gitignore"),
      ["node_modules/", "build/", "out/", ".cache/", "test-results/", ".husky/_/", "coverage/"]
        .map((name) => "/" + name)
        .join("\n"),
    );
    git("add", ".gitignore");
    git("commit", "-q", "--allow-empty", "-m", "init");
    const headSha = git("rev-parse", "HEAD").trim();
    git("branch", "child-one");
    const remote = path.join(root, "remote.git");
    git("clone", "--bare", repo, remote);
    git("branch", "-D", "child-one");
    const origin =
      scenario === "fix"
        ? "https://github.com/scott-r-lindsey/foom.git"
        : "https://github.com/fixture/offline.git";
    git("remote", "add", "origin", origin);
    git("config", `url.${remote}.insteadOf`, origin);
    git("config", "remote.pushDefault", "elsewhere");
    const forgeState = path.join(root, "forge.json");
    await writeFile(
      forgeState,
      JSON.stringify({
        pr: {
          headRepositoryOwner: { login: scenario === "fix" ? "scott-r-lindsey" : "fixture" },
          headRefOid: headSha,
          ...(scenario === "fix" ? { foomIsDraft: true } : {}),
        },
        ...(scenario === "fix" ? { foomDraftGate: true } : {}),
        checks: [{ bucket: scenario === "red" ? "fail" : "pass" }],
      }),
    );
    const credentials = path.join(root, "credentials.json");
    credentialFile = credentials;
    const findingsRound = ["binding", "fix", "restart-verdicts"].includes(scenario);
    // These cases release the author into automatic review. Even edit changes
    // only worktree contents, which the live review snapshot still checks.
    const fixedCheckoutReview =
      findingsRound ||
      ["clean", "cap", "red", "codex-bypass", "blocked", "edit", "no-verdict"].includes(scenario);
    const readiness = findingsRound ? await reviewReadiness(context, mark) : undefined;
    const handoffDriven = ["fix", "restart-verdicts", "codex-bypass", "red"].includes(scenario);
    const options = {
      fixture: "agent",
      args: [`--user-data-dir=${profile}`],
      env: {
        HOME: home,
        // Git and the fixed POSIX hook adapter require these system tool directories.
        PATH: [bin, "/usr/bin", "/bin"].join(path.delimiter),
        TEST_FAKE_CREDENTIALS: credentials,
        TEST_FORGE_STATE: forgeState,
        TEST_REVIEW_ROOT: root,
        ...(readiness ? { TEST_REVIEW_READY_URL: readiness.url } : {}),
        TEST_REVIEW_HANDOFF_DRIVEN: handoffDriven ? "1" : "0",
        TEST_REVIEW_ALLOW_INPUT: scenario === "fix" ? "1" : "0",
        TEST_REVIEW_BLOCK: scenario === "blocked" ? "1" : "0",
        TEST_REVIEW_OUTPUT: scenario === "concurrent" ? "1" : "0",
        TEST_REVIEW_RESTORE: ["concurrent", "restored-unread", "restart-verdicts"].includes(
          scenario,
        )
          ? "1"
          : "0",
      },
    };
    phase("launch trusted parent");
    const {
      app,
      page,
      parent: initialParent,
    } = await launchTrustedParent(context, {
      repo,
      credentials,
      options: options,
    });
    await installReviewFixture(app, repo, fixedCheckoutReview);
    readAppTimeline = () => snapshotReviewTimeline(app);
    const preserveAppTimeline = async () => {
      const recorded = await readAppTimeline();
      readAppTimeline = async () => recorded;
    };
    let parent = initialParent;
    const call = async (method, params = {}, error) => {
      const started = performance.now();
      let response;
      const mutation = ["create_worktree", "launch", "review", "close"].includes(method);
      if (mutation) phase(`start ${method}`);
      try {
        response = await fetch(parent.controlUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${parent.controlToken}`,
            "Content-Type": "application/json",
            "Foom-Control-Error-Details": "1",
            "Foom-Control-Launch-Refusals": "1",
          },
          body: JSON.stringify({ version: 1, instanceId: parent.instanceId, method, params }),
          // Worktree mutations include Git, durable writes, startup or removal.
          // A clean detached-review close measured 4,935ms on macOS CI (#989):
          // its Git identity/ref/reflog/cleanliness proof and removal are not a
          // five-second responsiveness read.
          // Await completion under the case deadline; reads/input retain their
          // short responsiveness bound as well as cancellation with the case.
          signal: mutation
            ? context.signal
            : AbortSignal.any([context.signal, AbortSignal.timeout(deadline(5000))]),
        });
      } catch (cause) {
        throw new Error(
          `Control request ${method} failed after ${Math.round(performance.now() - started)}ms`,
          { cause },
        );
      }
      context.diagnostic(`Control request ${method}: ${Math.round(performance.now() - started)}ms`);
      const body = await response.json();
      if (mutation) phase(`complete ${method}`);
      if (error) {
        assert.equal(response.ok, false);
        assert.equal(body.error, error);
        return body;
      }
      assert.equal(response.status, 200, `Control request ${method}: ${JSON.stringify(body)}`);
      return body.result;
    };
    const restoreParentGrant = async () => {
      const previousToken = parent.controlToken;
      phase("wait for restored parent credentials and role");
      // The fixture records credentials before terminal creation finishes and
      // control.bind authenticates the grant. Readiness needs both a fresh
      // record and a successful request, before measuring responsiveness.
      await expect
        .poll(async () => {
          const candidate = JSON.parse(await readFile(`${credentials}.app`, "utf8"));
          if (candidate.controlToken === previousToken) return false;
          const response = await fetch(candidate.controlUrl, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${candidate.controlToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              version: 1,
              instanceId: candidate.instanceId,
              method: "whoami",
              params: {},
            }),
            signal: context.signal,
          });
          const body = await response.json();
          if (response.status !== 200) return false;
          assert.equal(body.result.role, "orchestrator");
          parent = candidate;
          return true;
        })
        .toBe(true);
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
    phase("approve orchestrator");
    const confirmation = await confirmationPage(app, /^Make .+ the Foom orchestrator\?$/);
    await expect(
      confirmation.getByText(/Close its exited children, discarding their final screens/),
    ).toBeVisible();
    await confirmation.getByRole("button", { name: "Make orchestrator", exact: true }).click();
    await expect.poll(async () => (await call("whoami")).role).toBe("orchestrator");
    // This fixture explicitly chooses its reviewer; production starts with no provider default.
    await evaluateSettings(
      page,
      ({ oneShot, controlOnly, retainReviewers, reviewRounds }) =>
        window.desktop.saveSetup({
          defaultAgent: "claude",
          reviewRounds,
          ...(retainReviewers ? { closeFinishedAgents: false } : {}),
          // Control still observes the owned author. Keep board scans of
          // unrelated checkouts out of its serial forge reads.
          // The detached review resolves its own PR before board scans start.
          ...(oneShot || controlOnly ? { showPullRequests: false } : {}),
          ...(controlOnly ? { githubTransports: { "github.com": "cli" } } : {}),
        }),
      {
        oneShot: scenario === "one-shot",
        reviewRounds: scenario === "cap" ? 1 : 5,
        controlOnly: fixedCheckoutReview || scenario === "skip-bound",
        retainReviewers: scenario === "restart-verdicts",
      },
    );

    const skipsReview = ["skip-bound", "skip-unbound", "unbound-default"].includes(scenario);
    const tree = await call("create_worktree", {
      ...(skipsReview || ["binding", "unresolved"].includes(scenario)
        ? { branch: "child-scratch" }
        : { pullRequest: 340 }),
      idempotencyKey: "tree",
    });
    if (scenario === "unresolved") {
      const launch = { worktreeId: tree.resultId, agent: "claude", pullRequest: 340, review: {} };
      await writeFile(
        forgeState,
        JSON.stringify({
          pr: { headRepositoryOwner: { login: "fixture" }, headRefOid: "a".repeat(40) },
          checks: [{ bucket: "pass" }],
        }),
      );
      await call("launch", { ...launch, idempotencyKey: "mismatched-head" }, "pr_head_mismatch");
      const mismatch = await call("operation_status", { idempotencyKey: "mismatched-head" });
      assert.equal(mismatch.status, "failed");
      assert.equal(mismatch.reason, "pr_head_mismatch");
      await writeFile(forgeState, JSON.stringify({ error: true }));
      await call(
        "launch",
        {
          ...launch,
          idempotencyKey: "refused-author",
        },
        "pr_binding_unresolved",
      );
      assert.equal(existsSync(`${credentials}.build`), false);
      const operation = await call("operation_status", { idempotencyKey: "refused-author" });
      assert.equal(operation.status, "failed");
      return;
    }
    const focus = 'Measure "clearance"\nCheck assembly';
    const result = await call("launch", {
      worktreeId: tree.resultId,
      agent: "claude",
      prompt: "Fixture task",
      ...(["binding", "skip-bound"].includes(scenario) ? { pullRequest: 340 } : {}),
      ...(scenario === "cap" || scenario === "unbound-default"
        ? {}
        : {
            review: {
              ...(scenario === "restart-verdicts" && { focus }),
              rounds: skipsReview ? 0 : 3,
              ...(scenario === "codex-bypass" && { agent: "codex" }),
            },
          }),
      idempotencyKey: "author",
    });
    assert.equal(result.status, "succeeded");

    if (skipsReview) {
      const child = await call("session_state", { id: result.resultId });
      assert.equal(child.review, undefined);
      if (scenario === "skip-bound") assert.equal(child.pullRequest?.number, 340);
      await expect.poll(() => existsSync(`${credentials}.build`)).toBe(true);
      const launch = JSON.parse(await readFile(`${credentials}.build`, "utf8"));
      assert.ok(!launch.args.at(-1).includes("Foom will run a sequential review"));
      return;
    }

    if (["concurrent", "restored-unread"].includes(scenario)) {
      const concurrent = scenario === "concurrent";
      const count = concurrent ? 3 : 1;
      const rows = (current) =>
        current.evaluate(async () => (await window.desktop.workspace()).terminals);
      const ids = [result.resultId];
      const launchMore = async (generation) => {
        for (const index of [2, 3]) {
          const tree = await call("create_worktree", {
            branch: `child-${generation}-${index}`,
            idempotencyKey: `tree-${generation}-${index}`,
          });
          const child = await call("launch", {
            worktreeId: tree.resultId,
            agent: "claude",
            review: { rounds: 3 },
            idempotencyKey: `author-${generation}-${index}`,
          });
          assert.equal(child.status, "succeeded");
          ids.push(child.resultId);
        }
      };
      if (concurrent) await launchMore("initial");
      await expect
        .poll(
          async () =>
            (await rows(page)).filter(
              (row) => ids.includes(row.id) && row.review?.phase === "building",
            ).length,
        )
        .toBe(count);
      await expect
        .poll(async () => (await rows(page)).find((row) => row.id === parentId)?.conversationId)
        .toBe("parent-conversation");
      const roundTrips = async () => {
        for (let index = 0; index < 10; index++) {
          const start = performance.now();
          assert.equal((await call("whoami")).role, "orchestrator");
          assert.ok(performance.now() - start < deadline(5000));
        }
      };
      const roundTripsUnderOutput = async (branches) => {
        // Measure responsiveness with noisy PTYs, after checkout and launch
        // return. Keep that load out of Git, startup and shutdown.
        const gate = path.join(root, "output.go");
        await writeFile(gate, "");
        try {
          phase("wait for sustained child output");
          await expect
            .poll(() => branches.every((branch) => existsSync(`${credentials}.output-${branch}`)))
            .toBe(true);
          phase("measure control responsiveness under child output");
          await roundTrips();
        } finally {
          await unlink(gate);
        }
      };
      if (concurrent) {
        await roundTripsUnderOutput(["child-one", "child-initial-2", "child-initial-3"]);
      } else {
        await roundTrips();
      }
      if (!concurrent) {
        // Consume the background child placement before arranging the saved tiles.
        const childTile = page.locator(".terminal-tile").filter({
          has: page.locator(".tile-location", { hasText: "child-one" }),
        });
        await expect(childTile).toBeVisible();
        // Keep the parent visible while another tile owns focus across restart.
        await parentRow.locator(":scope > .board-row").click();
        // Placement now adds narrow columns; arrange a hidden child explicitly.
        await childTile.getByRole("button", { name: "Hide", exact: true }).click();
        await page.evaluate(() => window.desktop.appMenu.execute("tidy-tiles"));
        await expect(childTile).toHaveCount(0);
        await sizeTileBoard(app, page);
        await page.evaluate(() => window.desktop.appMenu.execute("split-right"));
        await expect(page.locator(".terminal-tile")).toHaveCount(2);
        await page.locator(`[data-drag-session="${ids[0]}"]`).click();
        await expect(childTile).toBeVisible();
        await expect
          .poll(
            async () => (await page.evaluate(() => window.desktop.windows.audio.state())).focusedId,
          )
          .toBe(ids[0]);
      }
      phase("quit initial app");
      await preserveAppTimeline();
      await quitAndWait(
        app,
        async () => {
          await app.evaluate(({ app }) => app.quit());
          await (await confirmationPage(app))
            .getByRole("button", { name: "Stop all and quit" })
            .click();
        },
        phase,
      );
      phase("launch restored app");
      const restored = await launchApp(context, { ...options, fixture: "restored" });
      const restoredPage = await boardPage(restored);
      await expect
        .poll(
          async () =>
            (await rows(restoredPage)).filter(
              (row) =>
                ids.includes(row.id) &&
                row.dormant &&
                row.review?.phase === "escalated" &&
                row.review.reason === "restored",
            ).length,
        )
        .toBe(count);
      await restoreParentGrant();
      await roundTrips();
      if (!concurrent) {
        const reminderTile = restoredPage.locator(".terminal-tile").filter({
          has: restoredPage.locator(".tile-attention", { hasText: "Child report unread" }),
        });
        await expect(reminderTile).toBeVisible();
        await reminderTile
          .getByRole("button", { name: "Dismiss incorrect attention flag" })
          .click();
        try {
          await expect(
            restoredPage.locator(".tile-attention", { hasText: "Child report unread" }),
          ).toHaveCount(0);
        } catch (error) {
          context.diagnostic(JSON.stringify(await rows(restoredPage)));
          throw error;
        }
        await expect(restoredPage.getByText("Unable to record feedback. Try again.")).toHaveCount(
          0,
        );
        return;
      }
      // Two new active loops beside the three restored/escalated loops must
      // also settle without resurrecting dormant automation.
      await launchMore("restored");
      await roundTripsUnderOutput(["child-restored-2", "child-restored-3"]);
      const currentRows = await rows(restoredPage);
      assert.equal(
        currentRows.filter(
          (row) =>
            ids.slice(3).includes(row.id) && !row.dormant && row.review?.phase === "building",
        ).length,
        2,
      );
      assert.equal(
        currentRows.filter(
          (row) =>
            ids.slice(0, 3).includes(row.id) && row.dormant && row.review?.reason === "restored",
        ).length,
        3,
      );
      return;
    }
    const authorId = result.resultId;
    const row = page.locator(`[data-drag-session="${authorId}"]`);
    const state = async () => (await call("session_state", { id: authorId })).review;
    const diagnoseParticipants = async (reviewerId) => {
      for (const [role, id] of [
        ["author", authorId],
        ["reviewer", reviewerId],
      ]) {
        if (id === undefined) continue;
        const participant = await call("session_state", { id }).catch(() => undefined);
        if (participant) {
          const { state, review, pullRequest, handoff } = participant;
          context.diagnostic(
            JSON.stringify({ role, state, review, pullRequest, handoff: handoff?.status }),
          );
        }
      }
      assert.deepEqual(await fixtureErrors(), []);
    };
    const fixtureErrors = async () => {
      const errors = [];
      for (const suffix of ["hook-error", "handoff-error", "fixture-error", "unexpected-input"]) {
        const file = `${credentials}.${suffix}`;
        if (existsSync(file)) errors.push(`${suffix}: ${await readFile(file, "utf8")}`);
      }
      return errors;
    };
    const observedReviewerIds = new Set();
    const waitStep = async (step, expectedReviewerId) => {
      phase(`wait for fixture ${step}`);
      mark("wait started", step);
      const file = `${credentials}.${step}`;
      try {
        if (readiness) {
          // The fixture signals after the atomic rename.
          await readiness.wait(step);
          assert.ok(existsSync(file), `Fixture must publish ${step}`);
        } else if (scenario === "one-shot") {
          await expect
            .poll(
              async () => {
                assert.deepEqual(await fixtureErrors(), []);
                return existsSync(file);
              },
              { message: `Fixture must publish ${step}` },
            )
            .toBe(true);
        } else {
          await waitForFixtureRecord(
            file,
            ["hook-error", "handoff-error", "fixture-error", "unexpected-input"].map(
              (suffix) => `${credentials}.${suffix}`,
            ),
            context.signal,
          );
        }
      } catch (error) {
        await reportTimeline(step);
        context.diagnostic(`Fixture ${step} record present: ${existsSync(file)}`);
        let reviewer;
        if (step === "review-1" || step === "review-2") {
          const inventory = await call("sessions").catch(() => undefined);
          reviewer = inventory?.sessions.find(
            (child) =>
              child.id !== authorId &&
              (expectedReviewerId === undefined
                ? child.review?.authorId === authorId
                : child.id === expectedReviewerId) &&
              !observedReviewerIds.has(child.id),
          );
          if (!reviewer) {
            const message = inventory
              ? `No new reviewer visible for ${step}`
              : `Reviewer visibility unavailable for ${step}`;
            context.diagnostic(message);
            console.info(message);
          }
        }
        await diagnoseParticipants(reviewer?.id);
        throw new Error(`Fixture must publish ${step}`, { cause: error });
      }
      mark("wait completed", step);
      phase(`observed fixture ${step}`);
    };
    const shot = async (name) => {
      await page.screenshot({
        path: evidencePath(`review-loop-${scenario}-${name}.png`),
      });
    };
    const go = async (step, command = {}) => {
      const file = path.join(root, step + ".go");
      await writeFile(file + ".tmp", JSON.stringify(command));
      await rename(file + ".tmp", file);
      mark("released", step);
    };
    if (scenario === "codex-bypass") {
      await waitStep("build");
      const save = evaluateSettings(page, () =>
        window.desktop.saveSetup({
          agentArguments: {
            codex: [
              "-c",
              'profiles={fixture={sandbox_mode="danger-full-access"}}',
              "-p",
              "fixture",
            ],
          },
        }),
      );
      const consent = await confirmationPage(app, "Save bypass defaults for Codex?");
      await consent.getByRole("button", { name: "Save bypass defaults", exact: true }).click();
      await save;
      // Let the review reach the reviewer launch guard with a bound green PR.
      await expect
        .poll(async () => (await call("session_state", { id: authorId })).pullRequest, {
          timeout: deadline(15000),
        })
        .toMatchObject({ number: 340, headSha, state: "OPEN", requiredChecks: "success" });
      await go("build");
      phase("wait for bypass escalation after author handoff");
      try {
        await expect.poll(state).toMatchObject({ phase: "escalated", reason: "bypass_default" });
      } catch (error) {
        await diagnoseParticipants();
        throw error;
      }
      phase("observed bypass escalation");
      // Create the direct-launch checkout only after the review so its initial
      // forge scan cannot join the author's handoff and exit refreshes.
      const childTree = await call("create_worktree", {
        branch: "child-bypass",
        idempotencyKey: "bypass-tree",
      });
      const refusal = await call(
        "launch",
        { worktreeId: childTree.resultId, agent: "codex", idempotencyKey: "bypass-child" },
        "bypass_default",
      );
      assert.deepEqual(refusal, { error: "bypass_default", agent: "codex" });
      assert.equal(existsSync(path.join(root, "codex-spawned")), false);
      const workspace = await page.evaluate(() => window.desktop.workspace());
      assert.equal(
        workspace.terminals.some((row) => row.agent === "codex"),
        false,
      );
      return;
    }
    if (scenario === "continue") {
      await waitStep("build");
      await call("stop", { id: authorId, idempotencyKey: "stop-old-author" });
      await expect
        .poll(async () => (await call("session_state", { id: authorId })).state)
        .toBe("exited");
      await call("close", { id: authorId, idempotencyKey: "close-old-author" });
      await call(
        "launch",
        {
          worktreeId: tree.resultId,
          agent: "claude",
          prompt: "x".repeat(16384),
          idempotencyKey: "continued-author-prompt-too-long",
        },
        "invalid_request",
      );
      const continued = await call("launch", {
        worktreeId: tree.resultId,
        agent: "claude",
        idempotencyKey: "continued-author",
      });
      assert.equal(continued.status, "succeeded");
      assert.notEqual(continued.resultId, authorId);
      const current = await call("session_state", { id: continued.resultId });
      assert.equal(current.review.pullRequest, 340);
      assert.equal(current.review.rounds, 3);
      assert.equal(current.review.phase, "building");
      assert.equal(current.name, "child-one");
      return;
    }
    if (scenario === "one-shot") {
      await waitStep("build");
      const before = await state();
      const reviewed = await call("review", {
        pullRequest: 340,
        since: headSha,
        focus: "Check zero",
        idempotencyKey: "one-shot",
      });
      assert.equal(reviewed.status, "succeeded");
      await waitStep("review-1", reviewed.resultId);
      phase("inspect detached reviewer");
      const invocation = JSON.parse(await readFile(`${credentials}.review-1`, "utf8"));
      assert.ok(invocation.args.at(-1).includes("changes since commit " + headSha));
      assert.ok(invocation.args.at(-1).includes('"Check zero"'));
      assert.ok(invocation.args.at(-1).includes("Do not post a PR comment"));
      const worktree = (await page.evaluate(() => window.desktop.workspace())).terminals.find(
        (row) => row.id === reviewed.resultId,
      ).worktree;
      assert.equal(git("-C", worktree, "rev-parse", "HEAD").trim(), headSha);
      assert.equal(git("-C", worktree, "rev-parse", "--abbrev-ref", "HEAD").trim(), "HEAD");
      // A real review leaves ignored dependencies and build/test output behind.
      const outputs = ["node_modules", "build", ".cache", ".husky/_", "test-results"];
      for (const name of outputs) {
        await mkdir(path.join(worktree, name), { recursive: true });
        await writeFile(path.join(worktree, name, "output"), "review output");
      }
      assert.equal((await call("session_state", { id: reviewed.resultId })).review, undefined);
      await go("review-1", { review: { verdict: "clean" } });
      phase("wait for detached reviewer handoff");
      await expect
        .poll(async () => (await call("session_state", { id: reviewed.resultId })).handoff?.status)
        .toBe("done");
      assert.deepEqual((await call("read_handoff", { id: reviewed.resultId })).review, {
        verdict: "clean",
      });
      assert.deepEqual(await state(), before);
      phase("stop detached reviewer");
      await call("stop", { id: reviewed.resultId, idempotencyKey: "stop-one-shot" });
      await expect
        .poll(async () => (await call("session_state", { id: reviewed.resultId })).state)
        .toBe("exited");
      assert.equal(
        (await call("close", { id: reviewed.resultId, idempotencyKey: "close-one-shot" })).status,
        "succeeded",
      );
      assert.equal(existsSync(worktree), false);
      await expect(page.locator(`[data-drag-session="${reviewed.resultId}"]`)).toHaveCount(0);
      assert.deepEqual(await state(), before);

      // Retained checkouts from earlier reviews are offered together after closure.
      const inventory = async () =>
        (await page.evaluate(() => window.desktop.sidebarInventory())).repositories.flatMap(
          (repository) => repository.worktrees,
        );
      const previous = new Set((await inventory()).map((checkout) => checkout.path));
      for (const key of ["retained-one", "retained-two"]) {
        assert.equal(
          (await call("create_worktree", { pullRequest: 340, review: true, idempotencyKey: key }))
            .status,
          "succeeded",
        );
      }
      const retained = (await inventory()).filter((checkout) => !previous.has(checkout.path));
      assert.equal(retained.length, 2);
      for (const checkout of retained)
        await writeFile(path.join(checkout.path, "review.txt"), "retained review evidence");
      phase("refresh closed PR status for retained checkouts");
      await writeFile(
        `${forgeState}.tmp`,
        JSON.stringify({
          pr: { headRefOid: headSha, state: "CLOSED" },
          checks: [{ bucket: "pass" }],
        }),
      );
      await rename(`${forgeState}.tmp`, forgeState);
      await evaluateSettings(page, () => window.desktop.saveSetup({ showPullRequests: true }));
      phase("wait for retained checkout approvals");
      const confirmation = await approvalPage(app);
      // The previous dialog instance is reused. Wait for renderer focus before
      // measuring and scrolling its removal buttons.
      await expect(confirmation.locator(".approval-queue")).toBeVisible();
      await expect.poll(() => confirmation.evaluate(() => document.hasFocus())).toBe(true);
      for (const checkout of retained)
        await expect(confirmation.getByText(checkout.path, { exact: true }).first()).toBeVisible();
      await expect(confirmation.getByText("review.txt", { exact: true })).toHaveCount(2);
      await expect(confirmation.locator(".approval-row")).toHaveCount(2);
      // An earlier poll can offer both removals before the board refresh settles.
      // Removing one path mid-refresh invalidates the batch for the other.
      const paths = retained.map((checkout) => checkout.path);
      await expect
        .poll(() => app.evaluate((_, paths) => globalThis.retainedReviewsSettled(paths), paths))
        .toBe(true);
      for (const checkout of retained) {
        phase("approve retained checkout removal");
        const request = confirmation
          .locator(".approval-row")
          .filter({ has: confirmation.getByText(checkout.path, { exact: true }) });
        await clickApproval(
          confirmation,
          request.getByRole("button", {
            name: "Discard 1 file and remove",
            exact: true,
          }),
        );
      }
      phase("wait for retained checkout removal");
      await expect.poll(() => retained.every((checkout) => !existsSync(checkout.path))).toBe(true);
      assert.equal(git("rev-parse", "--verify", "child-one").trim(), headSha);
      return;
    }
    await expect(row.locator('[data-review-phase="building"]')).toHaveText("Building");
    await shot("building");
    await waitStep("build");
    phase("wait for required checks");
    await expect
      .poll(
        async () => (await call("session_state", { id: authorId })).pullRequest?.requiredChecks,
        { timeout: deadline(15000) },
      )
      .toBe(scenario === "red" ? "failure" : "success");
    if (scenario === "fix") {
      await call("prompt", {
        id: authorId,
        text: "Continue fixture task",
        automatic: true,
        idempotencyKey: "continue",
      });
      await call("prompt", {
        id: authorId,
        text: "fixture-private-answer",
        sensitive: true,
        idempotencyKey: "sensitive",
      });
      await expect.poll(() => existsSync(`${credentials}.prompt-received`)).toBe(true);
    }
    await go("build", scenario === "blocked" ? { status: "blocked" } : {});
    if (scenario === "blocked") {
      await expect.poll(async () => (await state())?.phase).toBe("waiting-on-parent");
      await expect(row.locator('[data-review-phase="waiting-on-parent"]')).toHaveText(
        "Waiting on parent",
      );
      assert.notEqual((await call("session_state", { id: authorId })).state, "exited");
      await shot("waiting-on-parent");
      await call("prompt", {
        id: authorId,
        text: "Proceed within the existing scope",
        idempotencyKey: "unblock",
      });
      await expect.poll(async () => (await state())?.phase).toBe("building");
      await expect.poll(() => existsSync(`${credentials}.parent-replied`)).toBe(true);
      await go("resume");
      await waitStep("unblocked");
    }
    if (scenario === "red") {
      phase("wait for red-check escalation after author handoff");
      try {
        await expect.poll(async () => (await state())?.phase).toBe("escalated");
      } catch (error) {
        await diagnoseParticipants();
        throw error;
      }
      assert.deepEqual(await fixtureErrors(), []);
      phase("observed red-check escalation");
      assert.equal((await state()).reason, "checks not green");
      assert.notEqual((await call("session_state", { id: authorId })).state, "exited");
      assert.equal(existsSync(`${credentials}.review-1`), false);
    } else {
      await waitStep("review-1");
      await expect(row.locator('[data-review-phase="reviewing"]')).toHaveText(
        `Reviewing 1/${scenario === "cap" ? 1 : 3}`,
      );
      await shot("reviewing");
      if (scenario === "clean") {
        const reviewer = page.locator(".session-entry").filter({
          has: page.locator('.session-robot-mark[data-kind="review"]'),
        });
        await expect(reviewer.getByRole("img", { name: "Reviewer" })).toBeVisible();
        await expect(reviewer.locator('[data-review-phase="reviewing"]')).toHaveText(
          "Reviewing 1/3",
        );
        await expect(row.locator('.session-robot-mark[data-kind="rx"]')).toBeVisible();
        await reviewer.locator(":scope > .board-row").click();
        const tile = page.locator(".terminal-tile").filter({
          has: page.getByRole("img", { name: "Reviewer" }),
        });
        await expect(tile.locator('[data-review-phase="reviewing"]')).toHaveText("Reviewing 1/3");
        await parentRow.locator(":scope > .board-row").hover();
        const wave = reviewer.locator(".robot-wave-inner");
        await page.emulateMedia({ reducedMotion: "no-preference" });
        await expect
          .poll(() => wave.evaluate((node) => getComputedStyle(node).animationName))
          .toBe("robot-receive");
        await page.emulateMedia({ reducedMotion: "reduce" });
        await expect
          .poll(() => wave.evaluate((node) => getComputedStyle(node).animationName))
          .toBe("none");
        await page.mouse.move(1, 1);
        for (const [colorScheme, fill] of [
          ["light", "rgb(243, 240, 250)"],
          ["dark", "rgb(5, 4, 10)"],
        ]) {
          await page.emulateMedia({ colorScheme });
          await expect
            .poll(() =>
              reviewer.locator(".robot-lens").evaluate((node) => getComputedStyle(node).fill),
            )
            .toBe(fill);
          await reviewer.screenshot({
            path: evidencePath(`reviewer-mark-${colorScheme}-sidebar.png`),
          });
          await tile.locator(".tile-title").screenshot({
            path: evidencePath(`reviewer-mark-${colorScheme}-tile.png`),
          });
        }
        await page.emulateMedia({ colorScheme: null, reducedMotion: null });
      }

      const findings = {
        verdict: "findings",
        findings: [
          { file: "a.ts", line: 1, summary: "Incorrect zero result", scenario: "Call with zero" },
        ],
      };
      if (["clean", "fix", "cap"].includes(scenario)) {
        // The exited author remains visible while its reviewer can still find bugs.
        assert.equal((await call("session_state", { id: authorId })).state, "exited");
        if (scenario === "clean") {
          assert.deepEqual(
            await call(
              "close",
              { id: authorId, idempotencyKey: "close-during-review" },
              "conflict",
            ),
            {
              error: "conflict",
              reason: "review-in-progress",
              reviewRound: 1,
              hint: "wait-for-review-or-stop",
            },
          );
        }
        await expect(row).toBeVisible();
      }
      const firstReviewer = (await call("sessions")).sessions.find(
        (child) => child.id !== authorId && child.review?.authorId === authorId,
      );
      assert.ok(firstReviewer);
      observedReviewerIds.add(firstReviewer.id);
      phase("release first reviewer");
      if (scenario === "no-verdict") {
        await go("review-1", { exitWithoutVerdict: true });
        await expect.poll(state).toMatchObject({ phase: "escalated", reason: "missing verdict" });
        const attention = await call("wait_for", { mode: "attention", timeoutMs: 0 });
        assert.ok(
          attention.events.some(
            (event) =>
              event.id === authorId &&
              event.kind === "review_escalated" &&
              event.reason === "missing verdict",
          ),
        );
        const handoff = await call("read_handoff", { id: authorId });
        assert.equal(handoff.reviewPhase, "escalated");
        assert.equal(handoff.reviewReason, "missing verdict");
        assert.equal(handoff.reviewVerdict, undefined);
        const stopped = await call("session_state", { id: firstReviewer.id });
        assert.equal(stopped.state, "exited");
        assert.equal(stopped.handoff, undefined);
        assert.deepEqual(await fixtureErrors(), []);
        return;
      }
      await go("review-1", {
        review: findingsRound || scenario === "cap" ? findings : { verdict: "clean" },
        edit: scenario === "edit",
      });
      if (findingsRound) {
        await waitStep("fix");
        if (scenario === "binding")
          assert.equal(await readFile(`${credentials}.review-1-stop`, "utf8"), "accepted");
        phase("wait for fixing phase");
        await expect(row.locator('[data-review-phase="fixing"]')).toHaveText("Fixing 1/3");
        await shot("fixing");
        const handoff = await call("read_handoff", { id: authorId, seq: 1 });
        assert.equal(handoff.untrusted, true);
        assert.deepEqual(handoff.reviewVerdict, {
          ...findings,
          status: "accepted",
          round: 1,
          findingsCount: 1,
        });
        assert.equal((await state()).roundsRemaining, 2);
        const resumed = JSON.parse(await readFile(`${credentials}.fix`, "utf8"));
        assert.equal(resumed.args[resumed.args.indexOf("--resume") + 1], "author-conversation");
        assert.ok(resumed.args.at(-1).includes("Quoted review notes (JSON)"));
        phase("release fix worker");
        await go("fix");
        await waitStep("review-2");
        await expect(row.locator('[data-review-phase="reviewing"]')).toHaveText("Reviewing 2/3");
        await shot("reviewing-2");
        assert.equal((await state()).running, true);
        assert.equal((await state()).roundsRemaining, 1);
        assert.equal((await call("read_handoff", { id: authorId })).reviewVerdict?.round, 1);
        assert.equal((await call("session_state", { id: authorId })).state, "exited");
        await go("review-2", { review: { verdict: "clean" } });
      }
      phase("wait for final review phase");
      try {
        await expect
          .poll(async () => (await state())?.phase)
          .toBe(["edit", "cap"].includes(scenario) ? "escalated" : "clean");
      } catch (error) {
        const reviewerId = findingsRound
          ? (await call("sessions").catch(() => undefined))?.sessions.find(
              (child) =>
                child.id !== authorId &&
                child.id !== firstReviewer.id &&
                child.review?.authorId === authorId,
            )?.id
          : firstReviewer.id;
        await diagnoseParticipants(reviewerId);
        throw error;
      }
      if (scenario === "restart-verdicts") {
        for (const step of ["review-1", "review-2"]) {
          const invocation = JSON.parse(await readFile(`${credentials}.${step}`, "utf8"));
          assert.equal(invocation.args.at(-1).split(JSON.stringify(focus)).length, 2);
        }
        await expect(row.locator('[data-review-phase="clean"]')).toHaveAttribute("title", focus);
        const reviewers = (await call("sessions")).sessions.filter(
          (child) => child.id !== authorId && child.review?.authorId === authorId,
        );
        assert.equal(reviewers.length, 2);
        const expected = [
          { ...findings, status: "accepted", round: 1, findingsCount: 1 },
          { verdict: "clean", status: "accepted", round: 2, findingsCount: 0, findings: [] },
        ];
        for (const reviewer of reviewers) {
          assert.equal(reviewer.state, "exited");
          const verdict = (await call("read_handoff", { id: reviewer.id })).reviewVerdict;
          assert.deepEqual(verdict, expected[reviewer.id === firstReviewer.id ? 0 : 1]);
        }
        await expect
          .poll(async () =>
            page.evaluate(
              async (id) =>
                (await window.desktop.workspace()).terminals.find((entry) => entry.id === id)
                  ?.conversationId,
              parentId,
            ),
          )
          .toBe("parent-conversation");
        await preserveAppTimeline();
        await quitAndWait(
          app,
          async () => {
            await app.evaluate(({ app }) => app.quit());
            await (await confirmationPage(app))
              .getByRole("button", { name: "Stop all and quit" })
              .click();
          },
          phase,
        );
        const restored = await launchApp(context, { ...options, fixture: "restored" });
        await boardPage(restored);
        await restoreParentGrant();
        await expect.poll(async () => (await state())?.focus).toBe(focus);
        for (const reviewer of reviewers) {
          const index = reviewer.id === firstReviewer.id ? 0 : 1;
          await expect
            .poll(
              async () =>
                (await call("read_handoff", { id: reviewer.id }).catch(() => null))?.reviewVerdict,
            )
            .toEqual(expected[index]);
          const closed = await call("close", {
            id: reviewer.id,
            idempotencyKey: "close-restored-" + index,
          });
          assert.equal(closed.status, "succeeded", JSON.stringify(closed));
          assert.deepEqual(
            (await call("read_handoff", { id: reviewer.id })).reviewVerdict,
            expected[index],
          );
        }
        assert.deepEqual(await fixtureErrors(), []);
        return;
      }
      if (scenario === "edit") assert.equal((await state()).reason, "worktree changed");
      if (scenario === "cap") {
        assert.equal((await state()).reason, "round cap");
        assert.deepEqual((await state()).lastVerdict, findings);
        const handoff = await call("read_handoff", { id: authorId });
        assert.equal(handoff.reviewReason, "round cap");
        assert.deepEqual(handoff.reviewVerdict, {
          ...findings,
          status: "accepted",
          round: 1,
          findingsCount: 1,
        });
        await call("read_handoff", { id: firstReviewer.id });
        await expect
          .poll(async () =>
            (await call("sessions")).sessions.some((child) => child.id === firstReviewer.id),
          )
          .toBe(false);
        const archived = await call("read_handoff", { id: firstReviewer.id });
        assert.deepEqual(archived.review, findings);
        assert.deepEqual(archived.reviewVerdict, {
          ...findings,
          status: "accepted",
          round: 1,
          findingsCount: 1,
        });
        assert.deepEqual((await state()).lastVerdict, findings);
      }
    }
    if (scenario === "clean") {
      const handoff = await call("read_handoff", { id: authorId });
      assert.equal(handoff.untrusted, true);
      assert.deepEqual(handoff.reviewVerdict, {
        verdict: "clean",
        status: "accepted",
        round: 1,
        findingsCount: 0,
        findings: [],
      });
      const review = await state();
      assert.equal(review.running, false);
      assert.equal(review.roundsRemaining, 0);
      const reviewer = (await call("sessions")).sessions.find(
        (child) => child.id !== authorId && child.review?.authorId === authorId,
      );
      assert.ok(reviewer);
      // Board observations are still off. Enabling them after the fake merge
      // requests a read even if the exit-triggered read already observed OPEN.
      await writeFile(
        `${forgeState}.tmp`,
        JSON.stringify({
          pr: { headRefOid: headSha, state: "MERGED" },
          checks: [{ bucket: "pass" }],
        }),
      );
      await rename(`${forgeState}.tmp`, forgeState);
      // Reuse the existing tracker setting transition; no test-only main API.
      await evaluateSettings(page, () => window.desktop.saveSetup({ showPullRequests: true }));
      await expect
        .poll(async () => (await call("session_state", { id: authorId })).pullRequest?.state, {
          timeout: deadline(60000),
        })
        .toBe("MERGED");
      await expect(row).toBeVisible();
      assert.ok((await call("sessions")).unreadHandoffs.includes(reviewer.id));
      const reviewerHandoff = await call("read_handoff", { id: reviewer.id });
      assert.equal(reviewerHandoff.reviewVerdict.status, "accepted");
      await expect
        .poll(async () =>
          (await call("sessions")).sessions.some((child) => child.id === reviewer.id),
        )
        .toBe(false);
      await expect(page.locator('.session-robot-mark[data-kind="review"]')).toHaveCount(0);
      assert.equal((await state()).phase, "clean");
      await call("read_handoff", { id: authorId });
      await expect(row).toBeVisible();
      assert.equal((await state()).phase, "clean");
      assert.ok(git("worktree", "list", "--porcelain").includes("child-one"));
      assert.equal(git("rev-parse", "--verify", "child-one").trim(), headSha);
    }
    if (scenario === "fix") {
      const threads = (await call("board_threads", { category: "children" })).threads;
      assert.equal(threads.length, 3);
      const authorThread = threads.find((thread) => thread.child?.id === authorId);
      assert.ok(authorThread);
      const story = async () => {
        let page = await call("board_read", { thread: authorThread.id });
        const posts = [...page.posts];
        while (page.next) {
          page = await call("board_read", { thread: authorThread.id, after: page.next });
          posts.push(...page.posts);
        }
        return posts.map((post) => post.text).join("\n");
      };
      await expect.poll(story).toContain('"phase":"clean"');
      const text = await story();
      for (const expected of [
        "launch",
        "Continue fixture task",
        "⟨redacted⟩ reply sent · delivered",
        "handoff",
        "review round start",
        "findings forwarded",
        "Incorrect zero result",
        "review transition",
      ])
        assert.ok(text.includes(expected), expected);
      assert.ok(!text.includes("fixture-private-answer"));
      assert.ok(!text.includes("Fixture output line"));
      assert.ok(
        !(await readFile(path.join(profile, "control", "board.json"), "utf8")).includes(
          "fixture-private-answer",
        ),
      );
      // Sidebar rows hide at Close start. Use control state to observe both
      // reviewer removals before the explicit author Close takes the lease.
      phase("wait for automatic reviewer closure");
      const beforeClose = await call("sessions");
      const reviewers = beforeClose.sessions.filter(
        (child) => child.id !== authorId && child.review?.authorId === authorId,
      );
      assert.equal(reviewers.length, 2);
      for (const reviewer of reviewers) {
        assert.equal(reviewer.state, "exited");
        assert.ok(beforeClose.unreadHandoffs.includes(reviewer.id));
        const pending = await call("wait_for", {
          ids: [reviewer.id],
          until: "handoff",
          timeoutMs: 0,
        });
        assert.deepEqual(pending.changed, [reviewer.id]);
        assert.equal(
          (await call("read_handoff", { id: reviewer.id })).reviewVerdict.status,
          "accepted",
        );
      }
      await expect
        .poll(async () =>
          (await call("sessions")).sessions.some(
            (child) => child.id !== authorId && child.review?.authorId === authorId,
          ),
        )
        .toBe(false);
      for (const reviewer of reviewers)
        assert.equal(
          (await call("read_handoff", { id: reviewer.id })).reviewVerdict.status,
          "accepted",
        );
      const closed = await call("close", { id: authorId, idempotencyKey: "close-author" });
      assert.equal(closed.status, "succeeded", JSON.stringify(closed));
      await expect.poll(story).toContain("close");
      await page.getByRole("button", { name: "Open message board" }).click();
      const panel = page.getByRole("region", { name: "Message board", exact: true });
      await panel.getByRole("button", { name: "Children", exact: true }).click();
      await panel.locator(`[data-thread="${authorThread.id}"]`).click();
      await expect(panel.getByText(/Findings forwarded/)).toBeVisible();
      await expect(panel.getByText("Launched: Fixture task", { exact: true })).toBeVisible();
      await expect(
        panel.getByText("Prompt · ⟨redacted⟩ · delivered", { exact: true }),
      ).toBeVisible();
      const bodies = await panel.locator(".message-thread li p").allTextContents();
      assert.ok(
        bodies.every(
          (body) =>
            !body.includes('"authorId"') &&
            !body.includes('"prompt"') &&
            !body.includes("Quoted review notes (JSON)") &&
            !body.includes(authorId),
        ),
      );
      await expect(
        panel.getByText("Review follow-up started · automatic", { exact: true }),
      ).toBeVisible();
      await expect(panel.locator(".message-thread-list time")).toHaveCount(3);
      await panel.getByLabel("Reply").fill("Keep this human note");
      await panel.getByRole("button", { name: "Children", exact: true }).click();
      await expect(panel.getByLabel("Reply")).toHaveValue("Keep this human note");
      await panel.getByLabel("Reply").fill("");
      for (const colorScheme of ["light", "dark"]) {
        await page.emulateMedia({ colorScheme });
        await panel.locator(".message-thread").evaluate((element) => {
          element.scrollTop = 0;
        });
        await panel.screenshot({ path: evidencePath(`child-board-974/story-${colorScheme}.png`) });
        await panel.getByText(/Findings forwarded/).scrollIntoViewIfNeeded();
        await panel.screenshot({
          path: evidencePath(`child-board-974/findings-${colorScheme}.png`),
        });
      }
      await assertAccessible(page);
      await panel.getByRole("button", { name: "Close board" }).click();
    }
    await shot("finished");
    assert.deepEqual(await fixtureErrors(), []);
    await assertAccessible(page);
  });
}
