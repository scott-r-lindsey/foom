const { test } = require("./test-shard.js");
const assert = require("node:assert/strict");
const { mkdtemp, realpath, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { deadline, expect } = require("./test-policy.js");
const { boardPage, approvalPage, launchApp, removeAfterApps } = require("./harness.js");
const { runOrchestratorScenario } = require("./orchestrator-scenario.js");

test("console pairing requires trusted approval and gives only read-only repository scope", {
  timeout: deadline(45000),
}, async (context) => {
  const { assertCliPairing } = require("./cli-checks.js");
  const app = await launchApp(context, { fixture: "repository" });
  const page = await boardPage(app);
  const profile = await app.evaluate(({ app }) => app.getPath("userData"));
  const repository = await page.evaluate(
    async () => (await window.desktop.workspace()).repositories[0].path,
  );
  await assertCliPairing(
    context,
    path.join(__dirname, "../../build/console", process.platform === "win32" ? "foom.exe" : "foom"),
    profile,
    repository,
    () => approvalPage(app),
  );
});

test("an unborn repository reports no commits to opted-in control clients and MCP", {
  timeout: deadline(45_000),
  skip: process.platform === "win32" && "The fake agent is a POSIX script",
}, async (context) => {
  await runOrchestratorScenario(context, false, "no-commits");
});

test("an unborn repository reports no commits through the bundled CLI", {
  timeout: deadline(45_000),
  skip: process.platform === "win32" && "The fake agent is a POSIX script",
}, async (context) => {
  await runOrchestratorScenario(context, true, "no-commits");
});

test("Make orchestrator opens on its board and grants only on acceptance", {
  timeout: deadline(45_000),
  skip: process.platform === "win32" && "The fake agent is a POSIX script",
}, async (context) => {
  await runOrchestratorScenario(context, false, "grant-dialog");
});

test("an agent made orchestrator reports MCP attachment independently", {
  timeout: deadline(90_000),
  skip: process.platform === "win32" && "The fake agent is a POSIX script",
}, async (context) => {
  await runOrchestratorScenario(context, false, "attachment");
});

test("an Antigravity orchestrator has no MCP attachment indicator", {
  timeout: deadline(90_000),
  skip: process.platform === "win32" && "The fake agent is a POSIX script",
}, async (context) => {
  await runOrchestratorScenario(context, true, "attachment");
});

test("an agent made orchestrator manages and reviews only its own children", {
  timeout: deadline(90_000),
  skip: process.platform === "win32" && "The fake agent is a POSIX script",
}, async (context) => {
  await runOrchestratorScenario(context, false, "children");
});

test("an Antigravity orchestrator manages and reviews children through the packaged console", {
  timeout: deadline(90_000),
  skip: process.platform === "win32" && "The fake agent is a POSIX script",
}, async (context) => {
  await runOrchestratorScenario(context, true, "children");
});

test("an agent made orchestrator reviews worktree cleanup and revokes with a live child", {
  timeout: deadline(90_000),
  skip: process.platform === "win32" && "The fake agent is a POSIX script",
}, async (context) => {
  await runOrchestratorScenario(context, false, "cleanup");
});

test("an Antigravity orchestrator reviews worktree cleanup and revokes through the packaged console", {
  timeout: deadline(90_000),
  skip: process.platform === "win32" && "The fake agent is a POSIX script",
}, async (context) => {
  await runOrchestratorScenario(context, true, "cleanup");
});

test("a child hands off results through the CLI without terminal input and the parent pulls them", {
  skip: process.platform === "win32" && "The fake agent is a POSIX script",
}, async (context) => {
  await runOrchestratorScenario(context, false, "handoff");
});

test("an idle orchestrator waits on children without hiding real attention", {
  skip: process.platform === "win32" && "The fake agent is a POSIX script",
}, async (context) => {
  await runOrchestratorScenario(context, false, "waiting");
});

test("unread child events mark the orchestrator row and tile until human focus", {
  timeout: deadline(120_000),
  skip: process.platform === "win32" && "The fake agent is a POSIX script",
}, async (context) => {
  await runOrchestratorScenario(context, false, "unread");
});

test("local orchestrators exchange board posts and the human replies and resolves in light and dark", {
  timeout: deadline(90_000),
  skip: process.platform === "win32" && "The fake agent is a POSIX script",
}, async (context) => {
  await runOrchestratorScenario(context, false, "board");
});

test("orchestrator decision pill, contained preview, review, stale head, withdrawal and board wait", {
  timeout: deadline(90_000),
  skip: process.platform === "win32" && "The fake agent is a POSIX script",
}, async (context) => {
  await runOrchestratorScenario(context, false, "decisions");
});

test("a stalled native decision capture releases the next preview and cleans up its partition", {
  skip: process.platform !== "linux" && "Suspends the Linux fixture GPU to stall a native copy",
}, async (context) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "foom-decision-capture-")));
  removeAfterApps(context, root);
  await writeFile(path.join(root, "first.html"), "<p>First document</p>");
  await writeFile(path.join(root, "second.md"), "# Second document\n\nReadable Markdown.");
  await writeFile(path.join(root, "oversized.md"), "~~~\n" + "&".repeat(900_000) + "\n~~~");
  const app = await launchApp(context, { fixture: "empty-board" });
  await boardPage(app);
  const modulePath = path.resolve(__dirname, "../../build/main/previews/control-backend.js");
  const afterRefusal = await app.evaluate(
    async (_electron, { root, modulePath }) => {
      const { decisionPreview } = process.getBuiltinModule("module").createRequire(modulePath)(
        modulePath,
      );
      const render = decisionPreview();
      const [refused, accepted] = await Promise.all([
        render(root, "oversized.md"),
        render(root, "second.md"),
      ]);
      return [refused, accepted?.startsWith("data:image/png;base64,")];
    },
    { root, modulePath },
  );
  assert.deepEqual(afterRefusal, [null, true]);
  const gpu = await app.evaluate(
    ({ app }) => app.getAppMetrics().find(({ type }) => type === "GPU")?.pid,
  );
  assert.ok(gpu, "The fixture has its own GPU subprocess");
  try {
    await app.evaluate(
      ({ app, nativeImage }, { root, gpu, modulePath }) => {
        const { decisionPreview } = process.getBuiltinModule("module").createRequire(modulePath)(
          modulePath,
        );
        const render = decisionPreview();
        const state = (globalThis.stalledDecisionCapture = { attempts: 0, copySettled: false });
        app.once("browser-window-created", (_event, window) => {
          const contents = window.webContents;
          const protocol = contents.session.protocol;
          const unhandle = protocol.unhandle.bind(protocol);
          protocol.unhandle = (scheme) => {
            unhandle(scheme);
            state.cleaned = scheme === "foom-preview" && !protocol.isProtocolHandled(scheme);
          };
          contents.once("destroyed", () => {
            state.destroyedDuringCopy = !state.copySettled;
          });
          const capturePage = contents.capturePage.bind(contents);
          contents.capturePage = async () => {
            if (++state.attempts === 1)
              throw new Error("Current display surface not available for capture");
            process.kill(gpu, "SIGSTOP");
            const copying = capturePage();
            void render(root, "second.md").then((image) => {
              if (!image) {
                state.second = false;
                return;
              }
              const heading = nativeImage
                .createFromDataURL(image)
                .crop({ x: 120, y: 24, width: 320, height: 90 })
                .toBitmap();
              state.second = heading.some(
                (channel, index) => index % 4 !== 3 && Math.abs(channel - heading[index % 4]) > 100,
              );
            });
            try {
              return await copying;
            } finally {
              state.copySettled = true;
            }
          };
        });
        void render(root, "first.html").then((image) => {
          state.first = image;
        });
      },
      {
        root,
        gpu,
        modulePath,
      },
    );
    await expect
      .poll(() => app.evaluate(() => globalThis.stalledDecisionCapture))
      .toMatchObject({
        attempts: 2,
        copySettled: false,
        destroyedDuringCopy: true,
        cleaned: true,
        first: null,
      });
  } finally {
    process.kill(gpu, "SIGCONT");
  }
  await expect.poll(() => app.evaluate(() => globalThis.stalledDecisionCapture.second)).toBe(true);
});

test("same-tile orchestrator resume retains its live children with fresh credentials", {
  timeout: deadline(90_000),
  skip: process.platform === "win32" && "The fake agent is a POSIX script",
}, async (context) => {
  await runOrchestratorScenario(context, false, "resume");
});

test("revoking an exited orchestrator prevents automatic role recovery on resume", {
  timeout: deadline(90_000),
  skip: process.platform === "win32" && "The fake agent is a POSIX script",
}, async (context) => {
  await runOrchestratorScenario(context, false, "resume-revoked");
});

test("a CLI-only orchestrator has no Resume promise or exited Revoke menu item", {
  timeout: deadline(90_000),
  skip: process.platform === "win32" && "The fake agent is a POSIX script",
}, async (context) => {
  await runOrchestratorScenario(context, true, "resume-unsupported");
});

test("child host pressure refuses with retry facts while human launches still start", {
  timeout: deadline(90_000),
  skip: process.platform === "win32" && "The fake agent is a POSIX script",
}, async (context) => {
  await runOrchestratorScenario(context, false, "pressure");
});

test("opt-in orchestrator wake cancels a raced menu, rejects visible menus and lost working, and submits once", {
  timeout: deadline(90000),
  skip: process.platform === "win32" && "The fake agent is a POSIX script",
}, async (context) => {
  await runOrchestratorScenario(context, false, "wake");
});

test("an orchestrator launches an agy child with stderr help and a nonzero help exit", {
  timeout: deadline(90_000),
  skip: process.platform === "win32" && "The fake agent is a POSIX script",
}, async (context) => {
  await runOrchestratorScenario(context, true, "agy-prompt");
});
