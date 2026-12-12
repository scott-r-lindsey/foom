import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { fixtureEnvironment } from "../tests/helpers/environment.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gitSync } from "../tests/helpers/git.js";
import { evidenceChanges, evidencePlan, formatEvidence, fanOut } from "./electron-evidence.mjs";
import { changedPaths, runAffected, selectAffected, runCI } from "./electron-affected.mjs";

test("affected selection unions mapped areas deterministically", () => {
  const paths = [
    "src/renderer/terminal/middle-click.ts",
    "src/renderer/preview/markdown.css",
    "src/renderer/sound/recording.ts",
  ];
  const expected = {
    full: false,
    reason: "All changed paths have explicit mappings",
    suites: [
      "preflight.test.js",
      "previews-agent.test.js",
      "previews-composition.test.js",
      "previews-files.test.js",
      "previews-focus.test.js",
      "previews-move.test.js",
      "previews-reload.test.js",
      "previews-security.test.js",
      "settings-accessibility.test.js",
      "settings-agents.test.js",
      "settings-appearance.test.js",
      "settings-general.test.js",
      "settings-sound.test.js",
      "terminal.test.js",
      "webgl.test.js",
      "workspace-cleanup.test.js",
      "workspace-commands.test.js",
      "workspace-repositories.test.js",
      "workspace-sidebar.test.js",
      "workspace-tiles.test.js",
      "workspace-windows.test.js",
    ],
  };
  assert.deepEqual(selectAffected(["src/renderer/preview/markdown.ts"]).suites, [
    "previews-agent.test.js",
    "previews-composition.test.js",
    "previews-files.test.js",
    "previews-focus.test.js",
    "previews-move.test.js",
    "previews-reload.test.js",
    "previews-security.test.js",
  ]);
  assert.deepEqual(selectAffected(["src/renderer/sound/volume-control.tsx"]).suites, [
    "preflight.test.js",
    "settings-accessibility.test.js",
    "settings-agents.test.js",
    "settings-appearance.test.js",
    "settings-general.test.js",
    "settings-sound.test.js",
  ]);
  assert.deepEqual(selectAffected(["src/renderer/sound/sound-controls.tsx"]).suites, [
    "preflight.test.js",
    "settings-accessibility.test.js",
    "settings-agents.test.js",
    "settings-appearance.test.js",
    "settings-general.test.js",
    "settings-sound.test.js",
  ]);
  assert.deepEqual(selectAffected(paths), expected);
  assert.deepEqual(selectAffected([...paths].reverse().concat(paths)), expected);
});

test("unknown paths and every shared boundary fall back to full, even beside mapped paths", () => {
  for (const path of [
    "new-area.ts",
    "src/renderer/sound/sound-controller.ts",
    "src/renderer/sound/web-audio.ts",
    "src/main/main.ts",
    "src/main/terminals/terminal-ipc.ts",
    "src/preload/preload.ts",
    "src/shared/terminal-host-protocol.ts",
    "src/renderer/index.html",
    "src/renderer/styles/styles.css",
    "tests/electron/harness.js",
    "tests/electron/process-audit.js",
    "tests/electron/test-shard.js",
    "tests/electron/shard-plan.json",
    "scripts/electron-tests.mjs",
    "forge.config.cjs",
    "package.json",
    "pnpm-lock.yaml",
    "AGENTS.md",
    "src/renderer/preview-other/file.ts",
  ]) {
    assert.equal(selectAffected(["src/renderer/preview/markdown.ts", path]).full, true, path);
  }
  assert.equal(selectAffected([]).full, true);
});

test("Git comparison includes branch, staged, unstaged, untracked, deleted and both renamed paths", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "foom-affected-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (args) => gitSync(args, { cwd, encoding: "utf8" });
  const commit = () =>
    git(["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "fixture"]);
  git(["init", "-q", "-b", "main"]);
  for (const name of ["committed", "staged", "unstaged", "deleted", "rename-old"])
    writeFileSync(join(cwd, name), name);
  git(["add", "."]);
  commit();
  git(["branch", "base"]);
  writeFileSync(join(cwd, "committed"), "branch edit");
  git(["add", "."]);
  commit();
  writeFileSync(join(cwd, "staged"), "index edit");
  renameSync(join(cwd, "rename-old"), join(cwd, "rename-new"));
  git(["add", "."]);
  writeFileSync(join(cwd, "unstaged"), "working edit");
  writeFileSync(join(cwd, "untracked\nfile"), "new");
  rmSync(join(cwd, "deleted"));
  assert.deepEqual(changedPaths("base", git), [
    "committed",
    "deleted",
    "rename-new",
    "rename-old",
    "staged",
    "unstaged",
    "untracked\nfile",
  ]);
  // A working-tree reversal must not hide committed or staged paths.
  writeFileSync(join(cwd, "committed"), "committed");
  writeFileSync(join(cwd, "staged"), "staged");
  const reversed = changedPaths("base", git);
  assert.ok(reversed.includes("committed"));
  assert.ok(reversed.includes("staged"));
  assert.throws(() => changedPaths("--invalid", git));
});

test("affected runner wraps Linux in Xvfb, forwards suites and propagates failures", () => {
  const calls = [];
  const options = {
    env: {},
    paths: (base) => {
      assert.equal(base, "origin/main");
      return ["src/renderer/preview/markdown.ts"];
    },
    run: (...args) => {
      calls.push(args);
      return { status: 7 };
    },
  };
  assert.equal(runAffected({ ...options, platform: "linux" }), 7);
  assert.deepEqual(calls[0], [
    "xvfb-run",
    [
      "-a",
      process.execPath,
      "scripts/electron-tests.mjs",
      "--suite=previews-agent.test.js",
      "--suite=previews-composition.test.js",
      "--suite=previews-files.test.js",
      "--suite=previews-focus.test.js",
      "--suite=previews-move.test.js",
      "--suite=previews-reload.test.js",
      "--suite=previews-security.test.js",
    ],
    { stdio: "inherit" },
  ]);
  assert.equal(runAffected({ ...options, platform: "win32" }), 7);
  assert.deepEqual(calls[1], [
    process.execPath,
    [
      "scripts/electron-tests.mjs",
      "--suite=previews-agent.test.js",
      "--suite=previews-composition.test.js",
      "--suite=previews-files.test.js",
      "--suite=previews-focus.test.js",
      "--suite=previews-move.test.js",
      "--suite=previews-reload.test.js",
      "--suite=previews-security.test.js",
    ],
    { stdio: "inherit" },
  ]);
});

test("comparison failure, empty changes, missing suite and unknown paths run the full suite", () => {
  for (const options of [
    {
      paths: () => {
        throw Error("missing base");
      },
    },
    { paths: () => [] },
    { paths: () => ["unknown"] },
    { paths: () => ["src/renderer/preview/markdown.ts"], inventory: [] },
  ]) {
    let called = false;
    assert.equal(
      runAffected({
        ...options,
        env: {},
        platform: "linux",
        run: (command, args) => {
          called = true;
          assert.equal(command, "xvfb-run");
          assert.deepEqual(args, ["-a", process.execPath, "scripts/electron-tests.mjs"]);
          return { status: 0 };
        },
      }),
      0,
    );
    assert.equal(called, true);
  }
  assert.throws(() => runAffected({ env: { FOOM_ELECTRON_SHARD: "1/4" } }), /unset/);
  assert.throws(
    () => runAffected({ env: {}, paths: () => [], run: () => ({ error: Error("spawn failed") }) }),
    /spawn failed/,
  );
  assert.equal(runAffected({ env: {}, paths: () => [], run: () => ({ status: null }) }), 1);
});

test("CI runner forwards exact suites and shard environment, and fails closed on invalid selection", () => {
  for (const suites of [[], ["previews-files.test.js", "previews-focus.test.js"]]) {
    const env = {
      FOOM_CI_ELECTRON_SUITES: JSON.stringify(suites),
      FOOM_ELECTRON_SHARD: suites.length ? "1/1" : "2/4",
    };
    assert.equal(
      runCI({
        env,
        run: (command, args, options) => {
          assert.equal(command, process.execPath);
          assert.deepEqual(args, [
            "scripts/electron-tests.mjs",
            "--shared-ci-build",
            ...suites.map((suite) => `--suite=${suite}`),
          ]);
          assert.equal(options.env, env);
          return { status: 7 };
        },
      }),
      7,
    );
  }
  for (const value of [
    undefined,
    "broken",
    "null",
    "{}",
    "[1]",
    '["../a.test.js"]',
    '["--help"]',
  ]) {
    assert.throws(() =>
      runCI({ env: { FOOM_CI_ELECTRON_SUITES: value }, run: () => assert.fail("must not launch") }),
    );
  }
  assert.throws(
    () =>
      runCI({
        env: { FOOM_CI_ELECTRON_SUITES: '["previews-files.test.js"]', FOOM_ELECTRON_SHARD: "2/4" },
      }),
    /shard 1\/1/,
  );
  assert.throws(
    () =>
      runCI({
        env: { FOOM_CI_ELECTRON_SUITES: "[]" },
        run: () => ({ error: Error("spawn failed") }),
      }),
    /spawn failed/,
  );
  assert.equal(runCI({ env: { FOOM_CI_ELECTRON_SUITES: "[]" }, run: () => ({ status: null }) }), 1);
});

test("workflow Electron env reaches the real CI entry through the package script in both modes", (context) => {
  const root = mkdtempSync(join(tmpdir(), "foom-ci-electron-entry-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  const record = join(root, "runner.json");
  // Substitute only the expensive suite runner. The package script, temp wrapper,
  // environment sanitizer and runCI entry point all execute their real code.
  writeFileSync(
    join(root, "scripts/electron-tests.mjs"),
    `
    import { writeFileSync } from 'node:fs';
    writeFileSync('runner.json', JSON.stringify({
      args: process.argv.slice(2),
      shard: process.env.FOOM_ELECTRON_SHARD,
      suites: process.env.FOOM_CI_ELECTRON_SUITES,
      receipt: process.env.FOOM_CI_ELECTRON_BUILD_RECEIPT,
      artifactId: process.env.FOOM_CI_ELECTRON_BUILD_ARTIFACT_ID,
      buildDirectory: process.env.FOOM_CI_ELECTRON_BUILD_DIR,
      session: process.env.FOOM_CONTROL_TOKEN,
    }));
  `,
  );
  const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const desktop = workflow.split("\n  desktop-linux:\n")[1].split("\n  desktop-windows:\n")[0];
  const bindings = [
    ...desktop
      .split("    env:\n")[1]
      .split("    steps: &electron_steps\n")[0]
      .matchAll(/ {6}(FOOM_[A-Z_]+): \$\{\{ (.*?) \}\}/g),
  ];
  assert.equal(bindings.length, 4);
  const [, buildDirectory] = desktop.match(
    /FOOM_CI_ELECTRON_BUILD_DIR: (\$\{\{ runner\.temp \}\}\/electron-build)/,
  );
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const [node, ...scripts] = manifest.scripts["test:electron:affected"].split(" ");
  assert.equal(node, "node");
  const args = [
    ...scripts.map((script) => fileURLToPath(new URL(`../${script}`, import.meta.url))),
    "--ci",
  ];
  const run = (env) => {
    rmSync(record, { force: true });
    const result = spawnSync(process.execPath, args, { cwd: root, env, encoding: "utf8" });
    assert.ifError(result.error);
    return { ...result, output: result.stdout + result.stderr };
  };
  const mapped = selectAffected(["src/renderer/preview/markdown.ts"]).suites;
  for (const [suites, shard] of [
    [[], "1/4"],
    [mapped, "1/1"],
  ]) {
    const env = fixtureEnvironment();
    delete env.NODE_TEST_CONTEXT;
    for (const [, name, expression] of bindings) {
      env[name] = runInNewContext(expression, {
        matrix: { shard },
        needs: {
          changes: { outputs: { electron_suites: JSON.stringify(suites) } },
          platform: {
            outputs: {
              electron_build_artifact_id: "123",
              electron_build_receipt: "fixture-receipt",
            },
          },
        },
      });
    }
    env.FOOM_CI_ELECTRON_BUILD_DIR = buildDirectory.replace("${{ runner.temp }}", root);
    env.FOOM_CONTROL_TOKEN = "fixture-session-must-be-stripped";
    const result = run(env);
    assert.equal(result.status, 0, result.output);
    assert.deepEqual(JSON.parse(readFileSync(record, "utf8")), {
      args: ["--shared-ci-build", ...suites.map((suite) => `--suite=${suite}`)],
      shard,
      suites: JSON.stringify(suites),
      receipt: "fixture-receipt",
      buildDirectory: `${root}/electron-build`,
    });
    for (const invalid of [undefined, "", "broken", "null", "{}", "[1]", '["../a.test.js"]']) {
      const invalidEnv = { ...env };
      if (invalid === undefined) delete invalidEnv.FOOM_CI_ELECTRON_SUITES;
      else invalidEnv.FOOM_CI_ELECTRON_SUITES = invalid;
      const failure = run(invalidEnv);
      assert.notEqual(failure.status, 0, failure.output);
      assert.match(failure.output, /(?:Missing|Invalid) FOOM_CI_ELECTRON_SUITES/);
      assert.equal(existsSync(record), false);
    }
  }
});

const source = "src/main/app.ts";
const other = "src/renderer/index.ts";
const evidence = {
  stale: false,
  suites: { "z.test.js": [source, other], "a.test.js": [source], "audit.test.js": [] },
};
const modified = (path) => ({ status: "M", path });

test("evidence requires exact source hits and keeps unconditional full-suite reasons", () => {
  for (const [path, reason] of [
    ["unknown", "unknown path"],
    ["src/renderer/preview/new.ts", "unmapped source"],
    ["package.json", "dependency"],
    ["pnpm-lock.yaml", "lockfile"],
    [".nvmrc", "toolchain"],
    ["tsconfig.main.json", "build configuration"],
    ["scripts/build.mjs", "build configuration"],
    [".github/workflows/ci.yml", "CI"],
    ["scripts/ci-changes.mjs", "CI"],
    ["tests/electron/harness.js", "test harness"],
    ["scripts/electron-tests.mjs", "test harness"],
    ["forge.config.js", "packaging"],
    ["src/main/installer.ts", "packaging"],
  ]) {
    const map = reason.startsWith("unmapped")
      ? evidence
      : { ...evidence, suites: { "a.test.js": [source, path] } };
    const plan = evidencePlan([modified(source), modified(path)], map);
    assert.equal(plan.full, true, path);
    assert.equal(plan.rows[1].reason, reason, path);
    assert.ok(formatEvidence(plan, []).includes(`full suite (${reason})`));
  }
  assert.match(formatEvidence(evidencePlan([], evidence), []), /no changed paths/);
});

test("boundary changes require an exact observation even when a sibling is mapped", () => {
  for (const path of [
    "src/preload/preload.ts",
    "src/main/terminal-ipc.ts",
    "src/main/security.ts",
    "src/main/sandbox.ts",
    "src/main/csp.ts",
    "src/shared/contract.ts",
  ]) {
    const changes = [modified(path)];
    const missing = evidencePlan(changes, evidence);
    assert.equal(missing.full, true);
    assert.match(missing.rows[0].reason, /boundary/);
    const mapped = evidencePlan(changes, { stale: false, suites: { "one.test.js": [path] } });
    assert.equal(mapped.full, false);
    assert.deepEqual(mapped.candidates, ["one.test.js"]);
  }
});

test("NUL diff retains rename pairs and deletions even for observed sources", () => {
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const changes = evidenceChanges(base, head, (args) => {
    assert.deepEqual(args, [
      "diff",
      "--name-status",
      "--find-renames",
      "-z",
      `${base}...${head}`,
      "--",
    ]);
    return ["D", source, "R100", "old\nfile", other, "T", source, ""].join("\0");
  });
  const plan = evidencePlan(changes, evidence);
  assert.deepEqual(
    plan.rows.map((row) => row.reason),
    ["deletion", "rename", "unsupported change"],
  );
  for (const change of changes) assert.equal(evidencePlan([change], evidence).full, true);
  assert.match(
    formatEvidence(plan, []),
    /"old\\nfile" → "src\/renderer\/index.ts" → full suite \(rename\)/,
  );
  assert.throws(() => evidenceChanges("--bad", head, () => assert.fail()), /Invalid comparison/);
  assert.throws(() => evidenceChanges(base, head, () => "R100\0old\0"), /Incomplete/);
});

test("a stale map forces full and preserves the per-path evidence and sorted union", () => {
  const changes = [modified(source), { status: "A", path: other }];
  const fresh = evidencePlan(changes, evidence);
  assert.equal(fresh.full, false);
  assert.match(formatEvidence(fresh, []), /Evidence plan — 2\/3 suites/);
  const stale = evidencePlan(changes, { ...evidence, stale: true });
  assert.equal(stale.full, true);
  const ranking = fanOut(stale, ["zero", other, source, "another"]);
  assert.deepEqual(ranking, [
    { path: source, count: 2 },
    { path: other, count: 1 },
    { path: "another", count: 0 },
    { path: "zero", count: 0 },
  ]);
  const report = formatEvidence(stale, ranking);
  assert.match(report, /^### Draft Linux Electron evidence \(report only\)/);
  assert.match(report, /^Stale coverage map — full suite recommended\.$/m);
  assert.match(report, /Evidence plan — full suite/);
  assert.match(report, /"src\/renderer\/index.ts" → 1\/3 suites\n +z.test.js/);
  assert.match(report, /Map union before fallbacks — 2\/3 suites\n\n +a.test.js, z.test.js/);
  assert.match(report, /Highest fan-out .*2\/3 suites/);
  assert.doesNotMatch(
    formatEvidence(evidencePlan([modified("a\n::warning::##[x]")], evidence), []),
    /::|##\[/,
  );
});

test("only drafts emit the advisory report without providing selection outputs", () => {
  const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const step = workflow
    .split("      - name: Report draft Electron evidence")[1]
    .split("      - name:")[0];
  assert.match(
    step,
    /if: github.event_name == 'pull_request' && github.event.pull_request.draft == true/,
  );
  assert.match(step, /continue-on-error: true/);
  assert.match(step, /run: node scripts\/electron-affected.mjs --report/);
  assert.doesNotMatch(step, /id:|GITHUB_OUTPUT/);
});

test("required change detection emits full ready PR outputs when advisory imports throw", (t) => {
  const root = mkdtempSync(join(tmpdir(), "foom-evidence-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hook = join(root, "fail-evidence.mjs");
  writeFileSync(
    hook,
    `
    import { registerHooks } from "node:module";
    registerHooks({
      load(url, context, nextLoad) {
        if (url.endsWith("/electron-evidence.mjs") || url.endsWith("/electron-coverage.mjs"))
          throw new Error("advisory module unavailable");
        return nextLoad(url, context);
      },
    });
  `,
  );
  const event = join(root, "event.json");
  const output = join(root, "outputs");
  writeFileSync(
    event,
    JSON.stringify({
      action: "ready_for_review",
      pull_request: { draft: false, base: { sha: "a".repeat(40) }, head: { sha: "b".repeat(40) } },
    }),
  );
  const run = (script, ...args) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        pathToFileURL(hook).href,
        fileURLToPath(new URL(script, import.meta.url)),
        ...args,
      ],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...fixtureEnvironment(),
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_EVENT_PATH: event,
          GITHUB_OUTPUT: output,
          GITHUB_WORKFLOW_SHA: "",
        },
      },
    );
  for (const flag of ["--report", "--fan-out"]) {
    const advisory = run("./electron-affected.mjs", flag);
    assert.notEqual(advisory.status, 0);
    assert.match(advisory.stderr, /advisory module unavailable/);
  }
  const required = run("./ci-changes.mjs");
  assert.equal(required.status, 0, required.stderr);
  const outputs = Object.fromEntries(
    readFileSync(output, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split("=")),
  );
  assert.equal(outputs.desktop_required, "true");
  assert.equal(outputs.electron_suites, "[]");
  for (const [platform, count] of [
    ["linux", 5],
    ["windows", 6],
    ["macos", 8],
  ]) {
    assert.equal(JSON.parse(outputs[`desktop_matrix_${platform}`]).length, count);
  }
});
