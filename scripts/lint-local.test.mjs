import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gitSync } from "../tests/helpers/git.js";

function fixture(context) {
  const root = mkdtempSync(join(tmpdir(), "foom-lint-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(new URL("../tests/helpers/git.js", import.meta.url), join(root, "tests/helpers/git.js"));
  const git = (...args) => gitSync(args, { cwd: root });
  git("init", "-q", "-b", "main");
  git("commit", "-qm", "initial", "--allow-empty");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  for (const dir of ["scripts", "src", "test-results", "node_modules/oxlint/bin"])
    mkdirSync(join(root, dir), { recursive: true });
  for (const name of [
    "lint-local.mjs",
    "validation-fingerprint.mjs",
    "go-toolchain.mjs",
    "node-runtime.mjs",
  ])
    cpSync(new URL(name, import.meta.url), join(root, "scripts", name));
  writeFileSync(
    join(root, "node_modules/oxlint/bin/oxlint"),
    `
    const fs = require('node:fs');
    fs.appendFileSync('test-results/runs', 'run\\n');
    if (fs.readFileSync('src/type.ts', 'utf8') === 'fail') process.exitCode = 1;
  `,
  );
  writeFileSync(join(root, "src/type.ts"), "original");
  const run = () =>
    spawnSync(process.execPath, ["scripts/lint-local.mjs"], { cwd: root, encoding: "utf8" });
  const runs = () =>
    readFileSync(join(root, "test-results/runs"), "utf8").trim().split("\n").length;
  return { root, git, run, runs };
}

test("fetching a different exception blob invalidates local lint without worktree edits", (context) => {
  const { root, git, run, runs } = fixture(context);
  const path = join(root, "scripts/area-exceptions.json");
  for (const contents of ['{"a":["type b"]}', "{}"]) {
    writeFileSync(path, contents);
    git("add", "scripts/area-exceptions.json");
    git("commit", "-qm", "change baseline");
  }
  git("commit", "-qm", "unrelated", "--allow-empty");

  // Only the remote-tracking ref moves between lint runs.
  for (const [ref, expected] of [
    ["HEAD~3", 1],
    ["HEAD~2", 2],
    ["HEAD~1", 3],
    ["HEAD", 3],
    ["HEAD~3", 4],
  ]) {
    git("update-ref", "refs/remotes/origin/main", ref);
    assert.equal(run().status, 0);
    assert.equal(runs(), expected, ref);
  }
});

test("local lint reuses only complete success and invalidates cross-file types, config and installed dependencies", (context) => {
  const { root, run, runs } = fixture(context);
  assert.equal(run().status, 0);
  assert.equal(run().status, 0);
  assert.equal(runs(), 1);
  for (const file of [
    "src/type.ts",
    ".oxlintrc.json",
    "tsconfig.json",
    "pnpm-lock.yaml",
    "node_modules/dependency.d.ts",
  ]) {
    const before = runs();
    writeFileSync(join(root, file), "changed");
    assert.equal(run().status, 0);
    assert.equal(runs(), before + 1, file);
    assert.equal(run().status, 0);
    assert.equal(runs(), before + 1, file);
  }
  rmSync(join(root, "src/type.ts"));
  assert.notEqual(run().status, 0);
  writeFileSync(join(root, "src/type.ts"), "fail");
  assert.notEqual(run().status, 0);
  const before = runs();
  assert.notEqual(run().status, 0);
  assert.equal(runs(), before + 1, "failures must never be cached");
});
