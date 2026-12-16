import { gitSync, gitEnvironment } from "../tests/helpers/git.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "yaml";
import { desktopMatrix, detectDesktop, requiresDesktop, electronSelection } from "./ci-changes.mjs";
import { shardBudgets } from "./rebalance-electron-shards.mjs";
import { packagingConfig, retryDownload } from "../.github/scripts/prepare-electron.mjs";
import { findReusableRun } from "../.github/scripts/ready-validation.mjs";

test("Electron preparation retries only transient downloads, at most three times", async () => {
  for (const error of [
    Object.assign(new Error("HTTP 504"), { response: { status: 504 } }),
    new Error("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) }),
    Object.assign(new Error("timed out"), { name: "TimeoutError" }),
    Object.assign(new Error("DNS lookup failed"), { code: "ENOTFOUND" }),
  ]) {
    let attempts = 0;
    const delays = [];
    const messages = [];
    const download = () => {
      attempts++;
      throw error;
    };
    const options = {
      sleep: async (delay) => delays.push(delay),
      log: (line) => messages.push(line),
    };
    await assert.rejects(
      retryDownload(download, options),
      /Electron download failed on attempt 3\/3/,
    );
    assert.equal(attempts, 3);
    assert.deepEqual(delays, [2000, 4000]);
    assert.match(messages.join("\n"), /attempt 1\/3.*retrying in 2s/);
    attempts = 0;
    assert.equal(
      await retryDownload(() => {
        attempts++;
        if (attempts === 1) throw error;
        return "cached";
      }, options),
      "cached",
    );
    assert.equal(attempts, 2);
  }
  for (const error of [
    Object.assign(new Error("HTTP 404"), { response: { status: 404 } }),
    Object.assign(new Error("HTTP 403"), { response: { status: 403 } }),
    Object.assign(new Error("bad checksum"), { name: "ChecksumMismatchError" }),
    Object.assign(new Error("disk full"), { code: "ENOSPC" }),
    new Error("unknown failure"),
  ]) {
    let attempts = 0;
    await assert.rejects(
      retryDownload(() => {
        attempts++;
        if (attempts > 1) return "must not succeed";
        throw error;
      }),
      /Electron download failed on attempt 1\/3/,
    );
    assert.equal(attempts, 1);
  }
});

test("Electron and Forge validate fixture cache hits and reject corrupt downloads without network", async () => {
  const { downloadArtifact } = await import("@electron/get");
  const { createHash } = await import("node:crypto");
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { runInNewContext } = await import("node:vm");
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  const directory = mkdtempSync(join(tmpdir(), "foom-electron-cache-"));
  const bytes = Buffer.from("fixture ZIP bytes; never executed or extracted");
  const version = require("electron/package.json").version;
  const file = `electron-v${version}-${process.platform}-${process.arch}.zip`;
  const checksums = { [file]: createHash("sha256").update(bytes).digest("hex") };
  let downloads = 0;
  let corrupt = false;
  const options = {
    version,
    artifactName: "electron",
    platform: process.platform,
    arch: process.arch,
    cacheRoot: directory,
    checksums,
    downloader: {
      download: async (_url, destination) => {
        downloads++;
        writeFileSync(destination, corrupt ? "corrupt" : bytes);
      },
    },
  };
  try {
    const cached = await downloadArtifact(options);
    assert.equal(downloads, 1);
    assert.equal(await downloadArtifact(options), cached);
    assert.equal(downloads, 1, "valid cache hit must make no downloader request");
    const original = { packagerConfig: { asar: true }, hooks: { prePackage: () => {} } };
    const context = {
      module: { exports: original },
      process: { env: { electron_config_cache: directory } },
      require: (name) => {
        assert.equal(name, "electron/checksums.json");
        return checksums;
      },
    };
    runInNewContext(packagingConfig, context);
    assert.equal(context.module.exports.hooks, original.hooks);
    assert.equal(original.packagerConfig.asar, true);
    assert.equal(
      await downloadArtifact({ ...options, ...original.packagerConfig.download }),
      cached,
    );
    assert.equal(downloads, 1, "Forge shares the verified ZIP without fetching remote checksums");
    writeFileSync(cached, "corrupt cache entry");
    // @electron/get verifies hits and replaces corrupt entries using a verified download.
    assert.equal(await downloadArtifact(options), cached);
    assert.equal(downloads, 2);
    writeFileSync(cached, "corrupt cache entry");
    corrupt = true;
    let attempts = 0;
    await assert.rejects(
      retryDownload(() => {
        attempts++;
        return downloadArtifact(options);
      }),
      /Electron download failed on attempt 1\/3:.*checksum/i,
    );
    assert.equal(attempts, 1, "checksum mismatch must never retry into success");
    assert.equal(downloads, 3);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("desktop and packaging share exact-version Electron caches without changing Release inputs", async () => {
  const { readFileSync } = await import("node:fs");
  const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  for (const name of ["desktop-linux", "platform"]) {
    const job = workflow.split(`\n  ${name}:\n`)[1].split(/\n {2}[a-z-]+:\n/)[0];
    assert.doesNotMatch(job.split("    steps:")[0], /runner\./);
    assert.match(job, /uses: actions\/cache@[a-f0-9]{40} # v5/);
    assert.match(job, /path: \$\{\{ runner.temp \}\}\/electron-cache/);
    assert.match(
      job,
      /key: electron-\$\{\{ runner.os \}\}-\$\{\{ runner.arch \}\}-\$\{\{ steps.electron.outputs.version \}\}/,
    );
    assert.doesNotMatch(job, /restore-keys:|continue-on-error:|permissions:|secrets\./);
    assert.match(job, /name: Prepare Electron binary\n {8}timeout-minutes: 3/);
    assert.match(job, /DEBUG: '@electron\/get:index'/);
    assert.match(job, /run: node \.github\/scripts\/prepare-electron.mjs/);
    assert.ok(job.indexOf("Cache Electron downloads") < job.indexOf("Prepare Electron binary"));
    if (name === "platform") {
      assert.match(job, /prepare-electron.mjs packaging/);
      assert.match(job, /run: pnpm run make/);
    }
  }
  const release = workflow.split("\n  macos-sign:\n")[1];
  assert.doesNotMatch(release, /actions\/cache@|prepare-electron.mjs|electron_config_cache/);
});

test("Electron cache identity CLI reports only the exact frozen lockfile version", async () => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const directory = mkdtempSync(join(tmpdir(), "foom-electron-identity-"));
  try {
    const output = join(directory, "github-output");
    const envFile = join(directory, "github-env");
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("../.github/scripts/prepare-electron.mjs", import.meta.url)), "cache"],
      {
        env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_ENV: envFile, RUNNER_TEMP: directory },
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "", "identity must not require/download the Electron binary");
    const lockfile = readFileSync(new URL("../pnpm-lock.yaml", import.meta.url), "utf8");
    const version = lockfile.match(
      / {6}electron:\n {8}specifier: [^\n]+\n {8}version: ([^\n]+)/,
    )?.[1];
    assert.ok(version);
    assert.equal(readFileSync(output, "utf8"), `version=${version}\n`);
    assert.equal(
      readFileSync(envFile, "utf8"),
      `electron_config_cache=${join(directory, "electron-cache")}\n`,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

const base = "a".repeat(40);
const head = "b".repeat(40);

test("only explicitly allowed documentation and reference changes skip desktop", () => {
  assert.equal(
    requiresDesktop([
      "README.md",
      "LICENSE",
      "AGENTS.md",
      "NOTICE",
      "docs/architecture.md",
      "docs/mockups/board.html",
      "inspiration/example.ts",
      "spikes/herdr/run.cjs.txt",
    ]),
    false,
  );
  for (const path of [
    "src/main/main.ts",
    "pnpm-lock.yaml",
    ".npmrc",
    "tests/electron/terminal.test.js",
    "scripts/build.mjs",
    ".github/workflows/ci.yml",
    "new.config",
    "docs/build.js",
    "docs/board.html",
    "docs/mockups/nested/board.html",
    "docs/mockups/board.js",
    "other.md",
    "README.md\nsrc/main/main.ts",
  ]) {
    assert.equal(requiresDesktop(["README.md", path]), true, path);
  }
  assert.equal(requiresDesktop([]), true);
});

test("PRs compare the merge base while pushes compare their previous commit", () => {
  for (const eventName of ["pull_request", "push"]) {
    const event = {
      before: base,
      after: head,
      pull_request: { base: { sha: base }, head: { sha: head } },
    };
    assert.equal(
      detectDesktop(eventName, event, (range) => {
        assert.equal(range, `${base}${eventName === "pull_request" ? "..." : ".."}${head}`);
        return "docs/product.md\0LICENSE\0";
      }),
      false,
    );
  }
});

test("deleted or renamed source paths still require desktop validation", () => {
  assert.equal(
    detectDesktop("push", { before: base, after: head }, () => "src/deleted.ts\0docs/moved.md\0"),
    true,
  );
});

test("manual runs, unknown events, new branches, and empty diffs require desktop", () => {
  const unexpectedDiff = () => {
    throw new Error("Unexpected diff");
  };
  assert.equal(detectDesktop("workflow_dispatch", {}, unexpectedDiff), true);
  assert.equal(detectDesktop("unknown", {}, unexpectedDiff), true);
  assert.equal(
    detectDesktop("push", { before: "0".repeat(40), after: head }, unexpectedDiff),
    true,
  );
  assert.equal(
    detectDesktop("push", { before: base, after: head }, () => ""),
    true,
  );
});

test("desktop jobs use five Linux, six Windows and eight macOS shards", () => {
  assert.deepEqual(desktopMatrix(), [
    { os: "ubuntu-24.04", shard: "1/5" },
    { os: "ubuntu-24.04", shard: "2/5" },
    { os: "ubuntu-24.04", shard: "3/5" },
    { os: "ubuntu-24.04", shard: "4/5" },
    { os: "ubuntu-24.04", shard: "5/5" },
    { os: "windows-2025", shard: "1/6" },
    { os: "windows-2025", shard: "2/6" },
    { os: "windows-2025", shard: "3/6" },
    { os: "windows-2025", shard: "4/6" },
    { os: "windows-2025", shard: "5/6" },
    { os: "windows-2025", shard: "6/6" },
    { os: "macos-15", shard: "1/8" },
    { os: "macos-15", shard: "2/8" },
    { os: "macos-15", shard: "3/8" },
    { os: "macos-15", shard: "4/8" },
    { os: "macos-15", shard: "5/8" },
    { os: "macos-15", shard: "6/8" },
    { os: "macos-15", shard: "7/8" },
    { os: "macos-15", shard: "8/8" },
  ]);
  assert.deepEqual(desktopMatrix(["ubuntu-24.04"]), [
    { os: "ubuntu-24.04", shard: "1/5" },
    { os: "ubuntu-24.04", shard: "2/5" },
    { os: "ubuntu-24.04", shard: "3/5" },
    { os: "ubuntu-24.04", shard: "4/5" },
    { os: "ubuntu-24.04", shard: "5/5" },
  ]);
});

test("only full macOS desktop jobs wait for Linux Electron and drafts build for Linux shards only", async () => {
  const { readFileSync } = await import("node:fs");
  const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const job = (name) => workflow.split(`\n  ${name}:\n`)[1].split(/\n {2}[a-z-]+:\n/)[0];
  const needs = (name) =>
    job(name)
      .match(/^ {4}needs: \[([^\]]+)\]$/m)[1]
      .split(", ");
  assert.doesNotMatch(workflow, /labeled|full-ci/);
  assert.deepEqual(needs("desktop-linux"), ["changes", "platform"]);
  assert.deepEqual(needs("desktop-windows"), ["changes", "platform-windows"]);
  assert.deepEqual(needs("remote-host"), ["changes"]);
  assert.deepEqual(needs("desktop-macos"), ["changes", "desktop-linux", "platform-macos"]);
  // All packages still need the complete same-run host catalog.
  assert.deepEqual(needs("platform"), ["changes", "remote-host"]);
  assert.deepEqual(needs("platform-macos"), ["changes", "remote-host", "desktop-linux"]);
  assert.deepEqual(needs("platform-macos-draft"), ["changes", "remote-host"]);
  assert.match(job("platform-macos-draft"), /os: \[macos-15\]/);
  assert.match(job("platform-macos-draft"), /^ {4}steps: \*platform_steps$/m);
  assert.match(job("platform"), /os: \[ubuntu-24.04\]/);
  assert.deepEqual(needs("platform-windows"), ["changes", "remote-host"]);
  assert.match(job("platform-windows"), /os: \[windows-2025\]/);
  assert.match(job("platform-macos"), /os: \[macos-15\]/);

  for (const os of ["linux", "windows", "macos"]) {
    const output = `desktop_matrix_${os}`;
    const desktop = job(`desktop-${os}`);
    assert.ok(job("changes").includes(`${output}: \${{ steps.changes.outputs.${output} }}`));
    assert.ok(desktop.includes(`include: \${{ fromJSON(needs.changes.outputs.${output}) }}`));
    assert.match(desktop, /fail-fast: false/);
    if (os !== "linux") {
      assert.match(desktop, /^ {4}steps: \*electron_steps$/m);
    }
  }
  assert.match(job("desktop-linux"), /^ {4}steps: &electron_steps$/m);
  assert.match(job("platform"), /^ {4}steps: &platform_steps$/m);
  assert.match(job("platform"), /^ {4}outputs: &platform_outputs$/m);
  assert.ok(
    job("platform").includes(
      "      electron_build_artifact_id: ${{ steps.upload-electron-build.outputs.artifact-id }}\n" +
        "      electron_build_receipt: ${{ steps.electron-build.outputs.electron_build_receipt }}\n",
    ),
  );
  for (const [os, producer] of [
    ["linux", "platform"],
    ["windows", "platform-windows"],
    ["macos", "platform-macos"],
  ]) {
    assert.ok(
      job(`desktop-${os}`).includes(
        `      FOOM_CI_ELECTRON_BUILD_ARTIFACT_ID: \${{ needs.${producer}.outputs.electron_build_artifact_id }}\n` +
          `      FOOM_CI_ELECTRON_BUILD_RECEIPT: \${{ needs.${producer}.outputs.electron_build_receipt }}\n`,
      ),
    );
    if (os !== "linux") {
      assert.match(job(producer), /^ {4}steps: \*platform_steps$/m);
      assert.match(job(producer), /^ {4}outputs: \*platform_outputs$/m);
    }
  }
  assert.match(
    job("desktop-linux"),
    /name: Download shared Electron build\n {8}timeout-minutes: 3\n {8}uses: actions\/download-artifact@[^\n]+\n {8}with:\n(?: {10}#[^\n]+\n)? {10}artifact-ids: \$\{\{ env\.FOOM_CI_ELECTRON_BUILD_ARTIFACT_ID \|\| 'missing' \}\}\n {10}path: \$\{\{ runner\.temp \}\}\/electron-build\n/,
  );
  assert.ok(
    job("platform").includes(
      "      - name: Build shared Electron app and fixtures\n" +
        "        if: runner.os == 'Linux' || needs.changes.outputs.draft == 'false'\n" +
        "        id: electron-build\n" +
        "        env:\n" +
        "          FOOM_CI_ELECTRON_BUILD_DIR: ${{ runner.temp }}\n" +
        "        run: node scripts/test-temp.mjs scripts/electron-tests.mjs --pack-ci-build\n" +
        "      - name: Upload shared Electron build\n" +
        "        if: runner.os == 'Linux' || needs.changes.outputs.draft == 'false'\n" +
        "        id: upload-electron-build\n",
    ),
  );
  assert.match(
    job("platform"),
    /id: upload-electron-build\n {8}uses: actions\/upload-artifact@[^\n]+\n {8}with:\n {10}name: electron-build-\$\{\{ runner\.os \}\}-attempt-\$\{\{ github\.run_attempt \}\}\n {10}path: \$\{\{ runner\.temp \}\}\/electron-build\.tar\.gz\n/,
  );
  for (const name of [
    "desktop-linux",
    "desktop-windows",
    "desktop-macos",
    "remote-host",
    "platform",
    "platform-windows",
    "platform-macos",
    "platform-macos-draft",
    "data-benchmarks",
  ]) {
    // With no status override, GitHub skips these jobs after any unmet dependency.
    let condition =
      "needs.changes.outputs.desktop_required == 'true' && needs.changes.outputs.reused_run_id == ''";
    if (["desktop-windows", "desktop-macos", "platform-macos", "data-benchmarks"].includes(name))
      condition += " && needs.changes.outputs.draft == 'false'";
    if (name === "platform-macos-draft") condition += " && needs.changes.outputs.draft == 'true'";
    assert.equal(parse(workflow).jobs[name].if, condition);
    assert.doesNotMatch(job(name), /^ {4}continue-on-error:/m);
  }
});

test("Electron step and job timeouts retain their platform-specific budgets", async () => {
  const { readFileSync } = await import("node:fs");
  const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const job = (name) => workflow.split(`\n  desktop-${name}:\n`)[1].split(/\n {2}[a-z-]+:\n/)[0];
  const steps = job("linux");
  for (const [os, platform, stepMinutes, jobMinutes] of [
    ["Linux", "ubuntu-24.04", 14, 20],
    ["Windows", "windows-2025", 14, 20],
    ["macOS", "macos-15", 20, 26],
  ]) {
    assert.equal(shardBudgets[platform].stepMinutes, stepMinutes);
    assert.ok(job(os.toLowerCase()).includes(`\n    timeout-minutes: ${jobMinutes}\n`));
    const prefix = os === "Linux" ? "xvfb-run -a " : "";
    assert.ok(
      steps.includes(
        `      - name: Test Electron on ${os}\n` +
          `        timeout-minutes: ${stepMinutes}\n` +
          `        if: runner.os == '${os}'\n` +
          (os === "Linux"
            ? "        env: &shared_build_env\n" +
              "          FOOM_CI_ELECTRON_BUILD_DIR: ${{ runner.temp }}/electron-build\n"
            : "        env: *shared_build_env\n") +
          `        run: ${prefix}pnpm run test:electron:affected --ci\n`,
      ),
      os,
    );
  }
});

test("nightly runs validate desktop until the current main commit is published", () => {
  const unexpectedDiff = () => {
    throw new Error("Unexpected diff");
  };
  assert.equal(detectDesktop("schedule", {}, unexpectedDiff, "false"), true);
  assert.equal(detectDesktop("schedule", {}, unexpectedDiff, "true"), false);
  assert.throws(
    () => detectDesktop("schedule", {}, unexpectedDiff, ""),
    /Missing scheduled nightly publication status/,
  );
});

test("invalid payloads and unavailable history fail instead of granting a skip", () => {
  for (const event of [{}, { before: "--help", after: head }, { before: base, after: null }]) {
    assert.throws(() => detectDesktop("push", event), /comparison commit/);
  }
  assert.throws(() => detectDesktop("pull_request", {}), /comparison commit/);
  assert.throws(
    () =>
      detectDesktop("push", { before: base, after: head }, () => {
        throw new Error("Missing history");
      }),
    /Missing history/,
  );
});

test("CLI uses real Git history, includes renamed source paths, and emits no skip on failure", async () => {
  const { spawnSync } = await import("node:child_process");
  const { createHash } = await import("node:crypto");
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const directory = mkdtempSync(join(tmpdir(), "foom-ci-"));
  const isolatedEnv = gitEnvironment();
  const git = (...args) => gitSync(args, { cwd: directory }).toString().trim();
  try {
    git("init", "--quiet");
    git("config", "user.name", "CI test");
    git("config", "user.email", "ci@example.invalid");
    mkdirSync(join(directory, ".github/workflows"), { recursive: true });
    const workflowPath = join(directory, ".github/workflows/ci.yml");
    const oldWorkflow = "name: Original CI\n";
    writeFileSync(workflowPath, oldWorkflow);
    writeFileSync(join(directory, "source.ts"), "export const value = 1;\n");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "initial");
    const initial = git("rev-parse", "HEAD");
    writeFileSync(join(directory, "README.md"), "Documentation\n");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "docs");
    const docs = git("rev-parse", "HEAD");
    const eventPath = join(directory, "event.json");
    const outputPath = join(directory, "output");
    const run = (before, after, draft, workflowSha = "") => {
      writeFileSync(
        eventPath,
        JSON.stringify({
          before,
          after,
          pull_request: { draft, base: { sha: before }, head: { sha: after } },
        }),
      );
      writeFileSync(outputPath, "");
      return spawnSync(
        process.execPath,
        [fileURLToPath(new URL("./ci-changes.mjs", import.meta.url))],
        {
          cwd: directory,
          env: {
            ...isolatedEnv,
            GITHUB_EVENT_NAME: draft === undefined ? "push" : "pull_request",
            GITHUB_EVENT_PATH: eventPath,
            GITHUB_OUTPUT: outputPath,
            GITHUB_WORKFLOW_SHA: workflowSha,
          },
          encoding: "utf8",
        },
      );
    };
    const outputs = () =>
      Object.fromEntries(
        readFileSync(outputPath, "utf8")
          .trimEnd()
          .split("\n")
          .map((line) => {
            const [key, value] = line.split("=");
            return [key, key === "workflow_fingerprint" ? value : JSON.parse(value)];
          }),
      );
    const full = {
      draft: false,
      desktop_matrix_linux: desktopMatrix(["ubuntu-24.04"]),
      desktop_matrix_windows: desktopMatrix(["windows-2025"]),
      desktop_matrix_macos: desktopMatrix(["macos-15"]),
      electron_suites: [],
    };
    assert.equal(run(initial, docs).status, 0);
    assert.deepEqual(outputs(), { ...full, desktop_required: false });
    mkdirSync(join(directory, "src/renderer/preview"), { recursive: true });
    writeFileSync(join(directory, "src/renderer/preview/markdown.ts"), "fixture");
    git("add", "src");
    git("-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "mapped");
    const mapped = git("rev-parse", "HEAD");
    assert.equal(run(docs, mapped, true).status, 0);
    const { electron_suites, ...draftOutputs } = outputs();
    assert.deepEqual(draftOutputs, {
      desktop_required: true,
      desktop_matrix_linux: [{ os: "ubuntu-24.04", shard: "1/1" }],
      draft: true,
      desktop_matrix_windows: [],
      desktop_matrix_macos: [],
    });
    assert.equal(electron_suites.length, 7);
    assert.equal(run(docs, mapped, false).status, 0);
    assert.deepEqual(outputs(), { ...full, desktop_required: true });
    git("mv", "source.ts", "NOTICE");
    git("-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "rename");
    assert.equal(run(docs, git("rev-parse", "HEAD")).status, 0);
    assert.deepEqual(outputs(), { ...full, desktop_required: true });
    writeFileSync(workflowPath, "name: Updated CI\n");
    git("add", ".github");
    git("-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "workflow");
    const updated = git("rev-parse", "HEAD");
    assert.equal(run(docs, updated, true).status, 0);
    assert.deepEqual(outputs(), {
      ...draftOutputs,
      electron_suites: [],
      desktop_matrix_linux: full.desktop_matrix_linux,
    });
    assert.equal(run(docs, updated, false, initial).status, 0);
    assert.equal(
      outputs().workflow_fingerprint,
      createHash("sha256").update(oldWorkflow).digest("hex"),
    );
    assert.equal(run(docs, updated, false, "f".repeat(40)).status, 0);
    assert.deepEqual(outputs(), { ...full, desktop_required: true });
    assert.notEqual(run("f".repeat(40), docs).status, 0);
    assert.equal(readFileSync(outputPath, "utf8"), "");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Linux preparation skips installed packages and bounds missing-package downloads", {
  skip: process.platform === "win32",
}, async () => {
  const { readFileSync } = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const step = workflow
    .split("- name: Prepare Linux display and sandbox\n")[1]
    .split("      # The full suite")[0];
  const script = step.split("        run: |\n")[1].replace(/^ {10}/gm, "");
  const stubs = `
dpkg-query() {
  if [[ "$*" == *xvfb && "$TEST_MISSING" == 1 ]]; then return 1; fi
  printf 'install ok installed'
}
sudo() {
  printf '%s\\n' "$*"
  if [[ "$*" == *update && "$TEST_UPDATE_FAIL" == 1 ]]; then return 17; fi
}
`;
  const run = (missing, failure = "0") =>
    spawnSync("bash", ["-e", "-c", stubs + script], {
      encoding: "utf8",
      env: { ...process.env, TEST_MISSING: missing, TEST_UPDATE_FAIL: failure },
    });
  const installed = run("0");
  assert.equal(installed.status, 0, installed.stderr);
  assert.doesNotMatch(installed.stdout, /apt-get/);
  assert.match(installed.stdout, /sysctl -w kernel.apparmor_restrict_unprivileged_userns=0/);
  const missing = run("1");
  assert.equal(missing.status, 0, missing.stderr);
  assert.match(
    missing.stdout,
    /Acquire::Retries=1.*Acquire::http::Timeout=30.*Acquire::https::Timeout=30.*update/,
  );
  assert.match(missing.stdout, /install -y xvfb/);
  const failure = run("1", "1");
  assert.equal(failure.status, 17);
  assert.doesNotMatch(failure.stdout, /install -y|sysctl/);
});

test("Electron shards and native packaging keep separate steps and diagnostics", async () => {
  const { readFileSync } = await import("node:fs");
  const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const desktop = workflow.split("\n  desktop-linux:\n")[1].split("\n  remote-host:\n")[0];
  const platform = workflow.split("\n  platform:\n")[1].split("\n  quality:\n")[0];
  const step = (job, name) => job.split(`      - name: ${name}\n`)[1].split("      - name:")[0];
  for (const name of [
    "Prepare Windows PowerShell runtime",
    "Test hooks and control storage with native OS tools",
    "Test Antigravity observer alone",
    "Test Git inventory paths on native filesystem",
    "Test preview containment on native filesystem",
    "Stamp nightly package version",
    "Package desktop application",
    "Verify macOS ad-hoc signature after packaging and fuses",
    "Test packaged terminal host on Linux",
    "Test packaged terminal host on macOS and Windows",
    "Upload tested installer and ZIP artifacts",
  ]) {
    assert.ok(platform.includes(`      - name: ${name}\n`), name);
    assert.ok(!desktop.includes(`      - name: ${name}\n`), name);
  }
  const phases = [
    "Build shared Electron app and fixtures",
    "Upload shared Electron build",
    "Test hooks and control storage with native OS tools",
    "Stamp nightly package version",
    "Package desktop application",
  ];
  const offsets = phases.map((name) => platform.indexOf(`      - name: ${name}\n`));
  assert.ok(
    offsets.every((offset, index) => offset >= 0 && (index === 0 || offset > offsets[index - 1])),
  );
  assert.doesNotMatch(platform, /matrix\.shard|FOOM_ELECTRON_SHARD/);
  assert.match(
    step(platform, "Test hooks and control storage with native OS tools"),
    /--no-file-parallelism/,
  );
  assert.match(
    step(platform, "Test Git inventory paths on native filesystem"),
    /--no-file-parallelism/,
  );
  assert.match(
    step(platform, "Test packaged terminal host on Linux"),
    /xvfb-run -a pnpm run test:packaged/,
  );
  assert.match(
    step(platform, "Verify macOS ad-hoc signature after packaging and fuses"),
    /codesign --verify --deep --strict/,
  );
  assert.match(desktop, /FOOM_ELECTRON_SHARD: \$\{\{ matrix\.shard \}\}/);
  assert.match(
    desktop,
    /name: electron-results-\$\{\{ matrix\.os \}\}-\$\{\{ strategy\.job-index \}\}/,
  );
  assert.match(platform, /name: platform-results-\$\{\{ matrix\.os \}\}/);
  for (const [job, diagnostic] of [
    [desktop, "Upload Electron timing and process diagnostics"],
    [platform, "Upload native and packaged timing and process diagnostics"],
  ]) {
    assert.match(job, /fail-fast: false/);
    assert.match(step(job, "Prepare Linux display and sandbox"), /if: runner\.os == 'Linux'/);
    assert.match(step(job, diagnostic), /if: always\(\)/);
    assert.match(step(job, diagnostic), /if-no-files-found: error/);
    assert.match(step(job, diagnostic), /retention-days: 3/);
  }
});

test("nightly publication waits for the full gate and reuses companion job packages", async () => {
  const { readFileSync } = await import("node:fs");
  const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const platform = workflow.split("\n  platform:\n")[1].split("\n  quality:\n")[0];
  const nightly = workflow.split("\n  nightly:\n")[1];
  assert.match(nightly, /needs: \[changes, quality, macos-sign\]/);
  assert.match(nightly, /needs\.quality\.result == 'success'/);
  assert.match(nightly, /needs\.changes\.outputs\.desktop_required == 'true'/);
  assert.match(
    nightly,
    /gh run download "\$RUN_ID" --name Foom-ubuntu-24.04 --name Foom-windows-2025 --name Foom-macos-signed/,
  );
  assert.doesNotMatch(nightly, /pnpm run make/);
  assert.match(platform, /name: Foom-\$\{\{ matrix\.os \}\}/);
  assert.match(platform, /path: out\/make\//);
  assert.match(platform, /retention-days: 3/);
  assert.doesNotMatch(platform, /permissions:|continue-on-error:/);
  const stamp = platform
    .split("      - name: Stamp nightly package version\n")[1]
    .split("      - name:")[0];
  assert.match(stamp, /github\.ref == 'refs\/heads\/main'/);
  assert.match(stamp, /github\.event_name == 'schedule'/);
  assert.match(stamp, /github\.event_name == 'workflow_dispatch' && inputs\.publish_nightly/);
  assert.ok(
    platform.indexOf("node scripts/nightly.mjs stamp") < platform.indexOf("run: pnpm run make"),
  );
  assert.ok(platform.indexOf("run: pnpm run make") < platform.indexOf("run: codesign --verify"));
  assert.ok(
    platform.indexOf("run: pnpm run test:packaged") <
      platform.indexOf("name: Upload tested installer and ZIP artifacts"),
  );
});

test("main jobs with skipped ancestors override implicit success()", async () => {
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const { jobs } = parse(
    readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
  );
  const violations = new Set();
  for (const [event_name, desktop, inputs] of [
    ["push", true, {}],
    ["push", false, {}],
    ["schedule", true, {}],
    ["schedule", false, {}],
    ["workflow_dispatch", true, {}],
    ["workflow_dispatch", true, { publish_nightly: true }],
    ["workflow_dispatch", false, { check_macos_credentials: true }],
  ]) {
    const results = new Map();
    function visit(name) {
      if (results.has(name)) return results.get(name);
      const job = jobs[name];
      const dependencies = [job.needs ?? []].flat();
      const needs = Object.fromEntries(dependencies.map((id) => [id, visit(id)]));
      // Evaluate eligibility before GitHub applies implicit success(). A successful
      // gate still carries its skipped ancestors to every downstream job.
      const condition = String(job.if ?? true)
        .replace(/^\s*\$\{\{|\}\}\s*$/g, "")
        .trim();
      const eligible = runInNewContext(condition.replace(/\bneeds\.([\w-]+)/g, 'needs["$1"]'), {
        github: { event_name, ref: "refs/heads/main" },
        inputs,
        needs,
        always: () => true,
        cancelled: () => false,
        failure: () => false,
      });
      const skipped = Object.values(needs).find((need) => need.skipped)?.skipped;
      if (eligible && skipped && !/^(!cancelled|always|failure)\(\)/.test(condition)) {
        violations.add(
          `${name} needs an explicit status check because ${skipped} skips on ${event_name}`,
        );
      }
      const outputs = {};
      if (eligible && name === "changes") {
        Object.assign(outputs, {
          desktop_required: String(desktop),
          draft: "false",
          reused_run_id: "",
        });
      }
      if (eligible && name === "checks") outputs.dev_audit_report = "report";
      const result = {
        result: eligible ? "success" : "skipped",
        outputs,
        skipped: eligible ? skipped : name,
      };
      results.set(name, result);
      return result;
    }
    for (const name of Object.keys(jobs)) visit(name);
  }
  assert.deepEqual([...violations], []);
});

test("cancellation stops release jobs even after their prerequisites succeeded", async () => {
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const { jobs } = parse(
    readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
  );
  for (const [name, event_name] of [
    ["macos-sign", "push"],
    ["nightly", "schedule"],
  ]) {
    const condition = jobs[name].if.replace(/\bneeds\.([\w-]+)/g, 'needs["$1"]');
    for (const cancelled of [false, true]) {
      const eligible = runInNewContext(condition, {
        github: { event_name, ref: "refs/heads/main" },
        needs: {
          changes: { outputs: { desktop_required: "true" } },
          quality: { result: "success" },
          "macos-sign": { result: "success" },
        },
        always: () => true,
        cancelled: () => cancelled,
      });
      assert.equal(eligible, !cancelled, `${name} with cancelled=${cancelled}`);
    }
    assert.match(condition, /^!cancelled\(\) &&/);
  }
});

test("the shared gate rejects any required job that fails, is cancelled or is skipped", {
  skip: process.platform === "win32",
}, async () => {
  const { readFileSync } = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const { quality } = parse(workflow).jobs;
  const gate = quality.steps.find((step) => step.name === "Require every check to pass");
  const bindings = {
    CHANGES: "changes",
    CHECKS: "checks",
    UNIT: "unit",
    DESKTOP_LINUX: "desktop-linux",
    DESKTOP_WINDOWS: "desktop-windows",
    DESKTOP_MACOS: "desktop-macos",
    REMOTE_HOST: "remote-host",
    PLATFORM: "platform",
    PLATFORM_WINDOWS: "platform-windows",
    PLATFORM_MACOS: "platform-macos",
    PLATFORM_MACOS_DRAFT: "platform-macos-draft",
    DATA_BENCHMARKS: "data-benchmarks",
  };
  assert.equal(gate.env.DRAFT, "${{ needs.changes.outputs.draft }}");
  assert.equal(parse(workflow).jobs.changes.outputs.draft, "${{ steps.changes.outputs.draft }}");
  assert.match(quality.if, /^always\(\)/);
  assert.deepEqual(quality.needs, Object.values(bindings));
  for (const [variable, job] of Object.entries(bindings))
    assert.equal(gate.env[variable], `\${{ needs.${job}.result }}`);
  const desktopJobs = Object.keys(bindings).slice(3);
  const run = (required, overrides = {}) =>
    spawnSync("bash", ["-e", "-c", gate.run], {
      env: {
        ...process.env,
        CHANGES: "success",
        CHECKS: "success",
        UNIT: "success",
        DRAFT: "false",
        DESKTOP_REQUIRED: required,
        ...Object.fromEntries(
          desktopJobs.map((job) => [job, required === "true" ? "success" : "skipped"]),
        ),
        PLATFORM_MACOS_DRAFT: "skipped",
        ...overrides,
      },
    }).status;
  assert.equal(run("true"), 0);
  assert.equal(run("false"), 0);
  const draft = {
    DRAFT: "true",
    DESKTOP_WINDOWS: "skipped",
    DESKTOP_MACOS: "skipped",
    PLATFORM_MACOS: "skipped",
    PLATFORM_MACOS_DRAFT: "success",
    DATA_BENCHMARKS: "skipped",
  };
  assert.equal(run("true", draft), 0);
  assert.equal(run("false", { DRAFT: "true" }), 0);
  for (const mode of [{ PLATFORM_MACOS_DRAFT: "skipped" }, draft]) {
    for (const variable of Object.keys(bindings)) {
      for (const result of ["success", "failure", "cancelled", "skipped", ""]) {
        if (result !== (mode[variable] ?? "success"))
          assert.equal(run("true", { ...mode, [variable]: result }), 1, `${variable}: ${result}`);
      }
    }
  }
  for (const result of ["failure", "cancelled", "skipped"]) {
    assert.equal(
      run("true", {
        DESKTOP_LINUX: result,
        DESKTOP_MACOS: "skipped",
        PLATFORM_MACOS: "skipped",
      }),
      1,
      `Linux Electron: ${result}`,
    );
  }
  for (const variable of desktopJobs) {
    for (const result of ["success", "failure", "cancelled"]) {
      assert.equal(run("false", { [variable]: result }), 1, `${variable}: ${result}`);
    }
  }
  assert.equal(run("false", { CHANGES: "failure" }), 1);
  assert.equal(run(""), 1);

  const reuse = {
    REUSED_RUN_ID: "123",
    READY_TRANSITION: "true",
    GITHUB_SERVER_URL: "https://github.com",
    GITHUB_REPOSITORY: "owner/repo",
    GITHUB_STEP_SUMMARY: "/dev/null",
    ...Object.fromEntries(desktopJobs.map((job) => [job, "skipped"])),
  };
  assert.equal(run("true", reuse), 0);
  assert.equal(run("false", reuse), 1);
  assert.equal(run("true", { ...reuse, READY_TRANSITION: "false" }), 1);
  assert.equal(run("true", { ...reuse, REUSED_RUN_ID: "" }), 1);
  assert.equal(run("true", { ...reuse, REUSED_RUN_ID: "invalid" }), 1);
  for (const variable of Object.keys(bindings)) {
    for (const result of ["success", "failure", "cancelled", "skipped", ""]) {
      const expected = desktopJobs.includes(variable) ? "skipped" : "success";
      if (result !== expected)
        assert.equal(run("true", { ...reuse, [variable]: result }), 1, `${variable}: ${result}`);
    }
  }
});

test("dependency jobs enable pinned pnpm before caching and freeze every repository install", async () => {
  const { readFileSync } = await import("node:fs");
  const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(manifest.packageManager, /^pnpm@\d+\.\d+\.\d+$/);
  assert.equal(manifest.scripts.audit, "node scripts/audit.mjs");
  assert.doesNotMatch(workflow, /\bnpm (?:ci|install|run)|\bnpx\b|cache: npm/);
  for (const name of ["checks", "unit", "desktop-linux", "remote-host", "platform", "mcp-probe"]) {
    const job = workflow.split(`\n  ${name}:\n`)[1].split(/\n {2}[a-z-]+:\n/)[0];
    const enable = job.indexOf("run: corepack enable");
    const cache = job.indexOf("cache: pnpm");
    const install = job.indexOf("run: pnpm install --frozen-lockfile");
    assert.ok(enable >= 0 && cache > enable && install > cache, name);
  }
  const checks = workflow.split("\n  checks:\n")[1].split("\n  unit:\n")[0];
  assert.match(checks, /run: pnpm run audit/);
  assert.doesNotMatch(checks, /continue-on-error/);
  const npmrc = readFileSync(new URL("../.npmrc", import.meta.url), "utf8");
  assert.match(npmrc, /^node-linker=hoisted$/m);
  assert.match(npmrc, /^package-import-method=hardlink$/m);
  assert.deepEqual(manifest.pnpm.onlyBuiltDependencies, ["electron", "esbuild", "node-pty"]);
});

test("native host matrix builds four same-run catalog entries without Release credentials", async () => {
  const { readFileSync } = await import("node:fs");
  const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const hosts = workflow.split("\n  remote-host:\n")[1].split("\n  platform:\n")[0];
  const platform = workflow.split("\n  platform:\n")[1].split("\n  quality:\n")[0];
  for (const [os, target] of [
    ["ubuntu-24.04", "linux-x64"],
    ["ubuntu-24.04-arm", "linux-arm64"],
    ["macos-15", "darwin-arm64"],
  ])
    assert.ok(hosts.includes(`{ os: ${os}, target: ${target}, name:`));
  assert.doesNotMatch(hosts, /macos-15-intel/);
  assert.equal((hosts.match(/os: macos-15,/g) ?? []).length, 1);
  assert.match(hosts, /name: darwin-arm64 \+ darwin-x64/);
  assert.match(hosts, /node-version-file: \.nvmrc\n +architecture: x64/);
  assert.match(hosts, /ESBUILD_BINARY_PATH: .*@esbuild\/darwin-arm64\/bin\/esbuild/);
  for (const name of ["remote-host-darwin-x64", "host-inputs-darwin-x64"])
    assert.ok(hosts.includes(`name: ${name}\n`));
  assert.match(hosts, /!remote-host-inputs\/darwin-arm64\/\*\*/);
  assert.doesNotMatch(hosts, /secrets\.|environment:|permissions:|continue-on-error:/);
  assert.match(hosts, /run: node scripts\/build-remote-host\.mjs/);
  assert.match(hosts, /node scripts\/nightly\.mjs stamp/);
  assert.match(hosts, /github\.event_name == 'workflow_dispatch' && inputs\.publish_nightly/);
  assert.match(hosts, /retention-days: 3/);
  assert.match(platform, /pattern: remote-host-\*/);
  assert.match(platform, /needs: \[changes, remote-host\]/);
  assert.ok(
    platform.indexOf("Download all four same-commit host builds") <
      platform.indexOf("run: pnpm run make"),
  );
});

test("Darwin assembly inputs stay in same-run artifacts and Developer ID keeps library validation", async () => {
  const { readFileSync } = await import("node:fs");
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const workflow = read("../.github/workflows/ci.yml");
  const hosts = workflow.split("\n  remote-host:\n")[1].split("\n  platform:\n")[0];
  const platform = workflow.split("\n  platform:\n")[1].split("\n  quality:\n")[0];
  const release = workflow
    .split("\n  macos-sign:\n")[1]
    .split("\n  macos-credentials:\n")[0]
    .split("\n  nightly:\n")[0];
  assert.match(read("../.nvmrc"), /^24\.\d+\.\d+\n$/);
  assert.match(hosts, /Upload credential-free Darwin SEA inputs\n +if: runner.os == 'macOS'/);
  assert.match(hosts, /FOOM_REMOTE_HOST_INPUTS_OUTPUT: remote-host-inputs/);
  for (const job of [platform, release]) {
    const download = job
      .split("- name: Download this run's Darwin SEA inputs")[1]
      .split("\n      - ")[0];
    assert.match(download, /pattern: host-inputs-darwin-\*/);
    assert.match(download, /path: \.cache\/remote-host-inputs/);
    assert.match(download, /merge-multiple: true/);
    assert.doesNotMatch(download, /run-id:|repository:|github-token:/);
  }
  assert.ok(
    release.indexOf("Download this run's Darwin SEA inputs") <
      release.indexOf("Import Release credentials"),
  );
  const developer = read("./entitlements-remote-host.plist");
  assert.deepEqual(
    [...developer.matchAll(/<key>([^<]+)<\/key>/g)].map((match) => match[1]),
    ["com.apple.security.cs.allow-jit"],
  );
  assert.match(
    read("./entitlements-adhoc.plist"),
    /com\.apple\.security\.cs\.disable-library-validation/,
  );
});

test("combined Darwin job runs every x64 probe and rejects build or startup failures", {
  skip: process.platform === "win32",
}, async () => {
  const { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const step = workflow
    .split("- name: Build and probe x64 Darwin host under Rosetta\n")[1]
    .split("      - name:")[0];
  const script = step.split("        run: |\n")[1].replace(/^ {10}/gm, "");
  const directory = mkdtempSync(join(tmpdir(), "foom-darwin-workflow-"));
  try {
    mkdirSync(join(directory, "remote-host-artifacts/darwin-x64"), { recursive: true });
    writeFileSync(
      join(directory, "remote-host-artifacts/darwin-x64/foom-host"),
      '#!/bin/bash\nprintf "%s" "$TEST_HOST_OUTPUT"\nexit "$TEST_HOST_STATUS"\n',
      { mode: 0o700 },
    );
    const stub = `node() {
      printf '%s\\n' "$*"
      case "$*" in
        *process.arch*) test "$TEST_FAIL" != arch ;;
        *spike-remote-host-signing*) test "$TEST_FAIL" != spike ;;
        *build-remote-host*) test "$TEST_FAIL" != build ;;
        *) return 99 ;;
      esac
    }
`;
    const run = (failure = "", status = "2", output = "Usage: foom-host --daemon|--connect") =>
      spawnSync("bash", ["-e", "-o", "pipefail", "-c", stub + script], {
        cwd: directory,
        encoding: "utf8",
        env: {
          ...process.env,
          TEST_FAIL: failure,
          TEST_HOST_STATUS: status,
          TEST_HOST_OUTPUT: output,
        },
      });
    const success = run();
    assert.equal(success.status, 0, success.stderr);
    assert.match(success.stdout, /process.arch.*x64/);
    assert.match(success.stdout, /spike-remote-host-signing\.mjs/);
    assert.match(success.stdout, /build-remote-host\.mjs/);
    for (const failure of ["arch", "spike", "build"])
      assert.notEqual(run(failure).status, 0, failure);
    assert.notEqual(run("", "0").status, 0);
    assert.notEqual(run("", "2", "unexpected Node error").status, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("only explicit draft PRs select affected suites; every other run keeps full coverage", () => {
  const draft = { pull_request: { draft: true, base: { sha: base }, head: { sha: head } } };
  const diff = (range) => {
    assert.equal(range, `${base}...${head}`);
    return "src/renderer/preview/markdown.ts\0";
  };
  assert.equal(electronSelection("pull_request", draft, diff).length, 7);
  for (const eventName of ["push", "schedule", "workflow_dispatch", "unknown"]) {
    assert.deepEqual(
      electronSelection(eventName, draft, () => assert.fail("unexpected diff")),
      [],
    );
  }
  for (const action of ["ready_for_review", "synchronize", "opened", "reopened"]) {
    for (const state of [false, undefined, "true"]) {
      assert.deepEqual(
        electronSelection(
          "pull_request",
          {
            action,
            pull_request: { ...draft.pull_request, draft: state },
          },
          () => assert.fail("unexpected diff"),
        ),
        [],
      );
    }
  }
  for (const paths of [
    "",
    "unknown\0",
    "src/renderer/preview/a.ts\0docs/validation.md\0",
    "src/renderer/preview/a.ts\0src/deleted.ts\0",
  ]) {
    assert.deepEqual(
      electronSelection("pull_request", draft, () => paths),
      [],
    );
  }
  assert.deepEqual(
    electronSelection("pull_request", draft, () => {
      throw Error("history unavailable");
    }),
    [],
  );
  assert.deepEqual(electronSelection("pull_request", draft, diff, []), []);
  assert.throws(
    () => electronSelection("pull_request", { pull_request: { draft: true } }),
    /comparison commit/,
  );
});

test("a partial draft check can never satisfy Quality gate, even before the ready run starts", async () => {
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const { quality } = parse(workflow).jobs;
  const expression = quality.name.match(/^\$\{\{ (.*) \}\}$/)[1];
  const checkName = (event_name, event, inputs = {}) =>
    runInNewContext(expression, { github: { event_name, event }, inputs });
  // Evaluate the actual workflow expression: job-level skips are successful on
  // GitHub, so even a skipped draft job must have a different check name.
  const statuses = new Map();
  const draft = { pull_request: { draft: true, base: { sha: base }, head: { sha: head } } };
  for (const conclusion of ["success", "skipped", "neutral", "failure", "cancelled"]) {
    const name = checkName("pull_request", draft);
    assert.equal(name, "Draft quality gate");
    statuses.set(name, conclusion);
    assert.equal(statuses.has("Quality gate"), false);
  }
  const ready = {
    ...draft,
    action: "ready_for_review",
    pull_request: { ...draft.pull_request, draft: false },
  };
  assert.equal(ready.pull_request.head.sha, draft.pull_request.head.sha);
  // No new check has started yet: changing readiness cannot manufacture the
  // missing required context from the already-completed draft result.
  assert.equal(statuses.has("Quality gate"), false);
  assert.equal(checkName("pull_request", ready), "Quality gate");
  assert.deepEqual(
    electronSelection("pull_request", ready, () => assert.fail("must run full")),
    [],
  );
  for (const eventName of ["push", "schedule", "workflow_dispatch"]) {
    assert.equal(checkName(eventName, {}), "Quality gate");
    assert.deepEqual(electronSelection(eventName, {}), []);
  }
  assert.equal(
    checkName("workflow_dispatch", {}, { check_macos_credentials: true }),
    "Credential-only gate",
  );
  assert.match(
    workflow,
    /types: \[opened, synchronize, reopened, ready_for_review, converted_to_draft\]/,
  );
  assert.match(workflow, /electron_suites: \$\{\{ steps.changes.outputs.electron_suites \}\}/);
  const desktop = workflow.split("\n  desktop-linux:\n")[1].split("\n  remote-host:\n")[0];
  assert.match(
    desktop,
    /FOOM_CI_ELECTRON_SUITES: \$\{\{ needs.changes.outputs.electron_suites \}\}/,
  );
  assert.match(desktop, /FOOM_ELECTRON_SHARD: \$\{\{ matrix.shard \}\}/);
  assert.match(desktop, /run: xvfb-run -a pnpm run test:electron:affected --ci/);
  assert.match(desktop, /run: pnpm run test:electron:affected --ci/);
  assert.equal(quality["continue-on-error"], undefined);
  assert.ok(quality.steps.every((step) => step["continue-on-error"] === undefined));
});

test("unverifiable ready transitions retain every shard even for documentation-only changes", () => {
  const ready = {
    action: "ready_for_review",
    pull_request: { draft: false, base: { sha: base }, head: { sha: head } },
  };
  assert.equal(
    detectDesktop("pull_request", ready, () => "docs/validation.md\0"),
    true,
  );
  assert.deepEqual(electronSelection("pull_request", ready), []);
});

function readyReuseFixture() {
  const repository = { id: 100 };
  const pull_request = {
    number: 42,
    draft: false,
    base: { sha: base, ref: "main", repo: repository },
    head: { sha: head, ref: "feature", repo: repository },
  };
  const context = {
    eventName: "pull_request",
    runId: 456,
    repo: { owner: "owner", repo: "repo" },
    payload: { action: "ready_for_review", pull_request, repository },
  };
  const run = {
    id: 123,
    run_attempt: 2,
    path: ".github/workflows/ci.yml",
    event: "pull_request",
    status: "completed",
    conclusion: "success",
    head_sha: head,
    repository,
    head_repository: repository,
    pull_requests: [structuredClone(pull_request)],
  };
  const workflowFingerprint = "c".repeat(64);
  const jobs = [
    "Change detection",
    "Static checks",
    "Unit tests and coverage",
    ...desktopMatrix().map(({ os, shard }) => `Electron (${os}, ${shard})`),
    "SQLite view benchmarks",
    "Remote host (linux-x64)",
    "Remote host (linux-arm64)",
    "Remote host (darwin-arm64 + darwin-x64)",
    "Native checks and packaging (ubuntu-24.04)",
    "Native checks and packaging (windows-2025)",
    "Native checks and packaging (macos-15)",
    "Draft quality gate",
  ].map((name) => ({
    name,
    status: "completed",
    conclusion: "success",
    head_sha: head,
    run_id: 123,
    run_attempt: 2,
  }));
  jobs[0].steps = [
    {
      name: `Record full PR inputs (100, main, ${base}, ${workflowFingerprint})`,
      status: "completed",
      conclusion: "success",
    },
  ];
  const report = { jobs, total_count: jobs.length };
  const calls = [];
  const warnings = [];
  const actions = {
    listWorkflowRuns: async (request) => {
      calls.push(request);
      return { data: { workflow_runs: [run] } };
    },
    listJobsForWorkflowRunAttempt: async (request) => {
      calls.push(request);
      return { data: report };
    },
  };
  const find = () =>
    findReusableRun({
      github: { rest: { actions } },
      context,
      workflowFingerprint,
      warn: (message) => warnings.push(message),
    });
  return { context, run, report, jobs, actions, calls, warnings, find };
}

test("ready reuse verifies an exact full CI attempt before returning its run ID", async () => {
  const fixture = readyReuseFixture();
  assert.equal(await fixture.find(), "123");
  assert.equal(fixture.calls.length, 2);
  assert.equal(fixture.calls[0].head_sha, head);
  assert.equal(fixture.calls[0].workflow_id, "ci.yml");
  assert.equal(fixture.calls[1].run_id, 123);
  assert.equal(fixture.calls[1].attempt_number, 2);
  fixture.jobs.at(-1).name = "Quality gate";
  assert.equal(await fixture.find(), "123");
});

test("ready reuse requires every full job even when the draft passed all Linux shards", async () => {
  const draft = readyReuseFixture();
  draft.report.jobs = draft.jobs.filter(({ name }) => !/^Electron \((windows|macos)-/.test(name));
  draft.report.total_count = draft.report.jobs.length;
  assert.equal(await draft.find(), "");
  for (const { name } of readyReuseFixture().jobs) {
    const fixture = readyReuseFixture();
    fixture.report.jobs = fixture.jobs.filter((job) => job.name !== name);
    fixture.report.total_count--;
    assert.equal(await fixture.find(), "", name);
  }
});

test("ready reuse rejects mismatched or incomplete proof and falls back on API failure", async () => {
  for (const [reason, alter] of Object.entries({
    "new push": ({ context }) => (context.payload.action = "synchronize"),
    "still draft": ({ context }) => (context.payload.pull_request.draft = true),
    "different PR": ({ run }) => (run.pull_requests[0].number = 999),
    "different head": ({ run }) => (run.head_sha = base),
    "changed base commit": ({ run }) => (run.pull_requests[0].base.sha = head),
    "changed base branch": ({ run }) => (run.pull_requests[0].base.ref = "other"),
    "different workflow": ({ run }) => (run.path = ".github/workflows/other.yml"),
    "different workflow bytes": ({ jobs }) => (jobs[0].steps[0].name += "mismatch"),
    "absent provenance": ({ jobs }) => (jobs[0].steps = []),
    "current run": ({ run }) => (run.id = 456),
    "running workflow": ({ run }) => (run.status = "in_progress"),
    "cancelled workflow": ({ run }) => (run.conclusion = "cancelled"),
    "affected matrix": ({ jobs }) => (jobs[3].name = "Electron (ubuntu-24.04, 1/1)"),
    "incomplete response": ({ report }) => report.total_count++,
    "missing fifth Linux shard": ({ jobs, report }) => {
      const index = jobs.findIndex(({ name }) => name === "Electron (ubuntu-24.04, 5/5)");
      assert.notEqual(index, -1);
      jobs.splice(index, 1);
      report.total_count--;
    },
    "missing packaging": ({ jobs, report }) => {
      jobs.splice(
        jobs.findIndex(({ name }) => name === "Native checks and packaging (macos-15)"),
        1,
      );
      report.total_count--;
    },
    "failed shard": ({ jobs }) => (jobs[3].conclusion = "failure"),
    "cancelled shard": ({ jobs }) => (jobs[3].conclusion = "cancelled"),
    "skipped host build": ({ jobs }) => {
      jobs.find(({ name }) => name === "Remote host (linux-x64)").conclusion = "skipped";
    },
    "mixed attempts": ({ jobs }) => (jobs[3].run_attempt = 1),
    "skipped gate": ({ jobs }) => (jobs.at(-1).conclusion = "skipped"),
  })) {
    const fixture = readyReuseFixture();
    alter(fixture);
    assert.equal(await fixture.find(), "", reason);
  }

  for (const method of ["listWorkflowRuns", "listJobsForWorkflowRunAttempt"]) {
    const fixture = readyReuseFixture();
    fixture.actions[method] = async () => {
      throw new Error("unavailable");
    };
    assert.equal(await fixture.find(), "");
    assert.equal(fixture.warnings.length, 1);
  }
});

test("only Change detection can look up previous CI and only on the ready transition", async () => {
  const { readFileSync } = await import("node:fs");
  const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const changes = workflow.split("\n  changes:\n")[1].split("\n  checks:\n")[0];
  const reuse = changes.split("        id: reuse\n")[1];
  const actionsReaders = workflow
    .split(/\n {2}(?=[a-z-]+:\n)/)
    .filter((job) => job.includes("actions: read"));
  assert.deepEqual(
    actionsReaders.map((job) => job.split(":")[0]),
    ["changes", "nightly"],
  );
  assert.match(changes, /permissions:\n {6}contents: read\n {6}actions: read/);
  assert.match(changes, /steps\.reuse\.outcome == 'success' && steps\.reuse\.outputs\.run-id/);
  assert.match(changes, /Record full PR inputs .*steps\.changes\.outputs\.workflow_fingerprint/);
  assert.match(
    changes,
    /steps\.changes\.outputs\.desktop_required == 'true' && steps\.changes\.outputs\.draft == 'false'/,
  );
  assert.match(
    reuse,
    /github\.event_name == 'pull_request' && github\.event\.action == 'ready_for_review'/,
  );
  assert.match(
    reuse,
    /github\.event\.pull_request\.draft == false && steps\.changes\.outputs\.workflow_fingerprint != ''/,
  );
  assert.match(reuse, /continue-on-error: true/);
  assert.match(reuse, /if \(runId\) core\.setOutput\('run-id', runId\)/);
});

test("full CI checks SQLite samples from the three Electron matrices", async (context) => {
  const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { checkBenchmarks } = await import("../.github/scripts/data-benchmarks.mjs");
  const { workload } = await import("../tests/electron/sqlite-measurements.js");
  const workflow = parse(
    readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
  );
  const job = workflow.jobs["data-benchmarks"];
  assert.equal(job.name, "SQLite view benchmarks");
  assert.deepEqual(job.needs, ["changes", "desktop-linux", "desktop-windows", "desktop-macos"]);
  assert.ok(job.steps.every((step) => step["continue-on-error"] === undefined));
  assert.deepEqual(
    job.steps.find((step) => step.uses?.startsWith("actions/download-artifact@")).with,
    {
      pattern: "electron-results-*",
      path: "${{ runner.temp }}/benchmark-results",
    },
  );
  assert.equal(
    job.steps.at(-1).run,
    'node .github/scripts/data-benchmarks.mjs "${{ runner.temp }}/benchmark-results"',
  );
  const dir = mkdtempSync(join(tmpdir(), "foom-benchmarks-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { GITHUB_SHA: "a".repeat(40), GITHUB_RUN_ID: "49382893886" };
  function save(os, platform, changes = {}, index = 0) {
    const folder = join(dir, `electron-results-${os}-${index}`);
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, `data-sqlite-measurements-${platform}.json`),
      JSON.stringify({
        platform,
        sha: env.GITHUB_SHA,
        runId: env.GITHUB_RUN_ID,
        workload,
        coldStartToFirstView: { samplesMs: Array(10).fill(platform === "linux" ? 500 : 900) },
        writeToView: { samplesMs: Array(50).fill(platform === "win32" ? 90 : 25) },
        ...changes,
      }),
    );
  }
  const check = () => checkBenchmarks(dir, false, env);
  save("ubuntu-24.04", "linux");
  save("macos-15", "darwin");
  assert.throws(check, /win32, found 0/);
  save("windows-2025", "win32", { platform: "linux" });
  assert.throws(check, /Wrong SQLite benchmark platform/);
  save("windows-2025", "win32", { workload: { ...workload, repositories: 1 } });
  assert.throws(check, /Wrong SQLite benchmark workload/);
  save("windows-2025", "win32", { writeToView: { samplesMs: [1] } });
  assert.throws(check, /Wrong SQLite writeToView sample count/);
  for (const sha of [undefined, "b".repeat(40)]) {
    save("windows-2025", "win32", { sha });
    assert.throws(check, /win32.*GITHUB_SHA/);
  }
  save("windows-2025", "win32");
  for (const runId of [undefined, "49382893885"]) {
    save("macos-15", "darwin", { runId });
    assert.throws(check, /darwin.*GITHUB_RUN_ID/);
  }
  save("macos-15", "darwin");
  check();
  for (const key of Object.keys(env)) {
    assert.throws(() => checkBenchmarks(dir, false, { ...env, [key]: undefined }), new RegExp(key));
  }
  const runner = { linux: "ubuntu-24.04", darwin: "macos-15", win32: "windows-2025" }[
    process.platform
  ];
  save(runner, process.platform, { sha: undefined, runId: undefined });
  checkBenchmarks(join(dir, `electron-results-${runner}-0`), true, {});
  save(runner, process.platform);
  save("macos-15", "darwin", {
    budgets: { writeToView: { enforced: false } },
    writeToView: { p95Ms: 1, samplesMs: Array(50).fill(26) },
  });
  assert.throws(check, /writeToView on darwin: measured p95 26 ms/);
  save("macos-15", "darwin");
  save("ubuntu-24.04", "linux", {
    coldStartToFirstView: { p95Ms: 1, samplesMs: Array(10).fill(501) },
  });
  assert.throws(check, /coldStartToFirstView on linux: measured p95 501 ms/);
  save("ubuntu-24.04", "linux", {}, 1);
  assert.throws(check, /linux, found 2/);
});
