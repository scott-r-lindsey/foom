import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bootstrap } from "../tests/electron/coverage.js";
import { fixtureEnvironment, runnerEnvironment } from "../tests/helpers/environment.js";
import {
  executedSources,
  generate,
  inputDigest,
  sourceIndex,
  startCapture,
} from "./electron-coverage.mjs";

function fixture(context) {
  const root = mkdtempSync(join(tmpdir(), "foom-coverage-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  function write(path, data) {
    const file = join(root, path);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, data);
  }
  const rows = [{ main: ["main/app.js"] }];
  for (const area of ["main", "preload", "renderer"]) {
    write(`src/${area}/app.ts`, "source");
    write(`build/${area}/app.js`, "// 😀\ncall()");
    write(
      `build/${area}/app.js.map`,
      JSON.stringify({
        version: 3,
        sources: [`../../src/${area}/app.ts`],
        names: [],
        mappings: ";AAAA",
      }),
    );
    if (area !== "main") rows.push({ file: `${area}/app.js`, ranges: [[6, 7, true]] });
  }
  write("tests/electron/example.test.js", "test");
  write("tests/electron/process-audit.test.js", "test");
  const directory = join(root, "raw");
  const save = (entries) =>
    write(
      "raw/example.test.js.jsonl",
      entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
    );
  save(rows);
  const digest = inputDigest(root);
  write("raw/inputs-at-start", digest);
  write("raw/electron-runner.json", JSON.stringify({ status: 0 }));
  return { root, directory, write, save, rows, digest };
}

test("source maps resolve UTF-16 offsets and output is independent of capture order and duplicates", (context) => {
  const { root, directory, save, rows, digest } = fixture(context);
  const map = generate(directory, root);
  assert.deepEqual(map, {
    digest,
    testExitCode: 0,
    suites: {
      "example.test.js": ["src/main/app.ts", "src/preload/app.ts", "src/renderer/app.ts"],
      "process-audit.test.js": [],
    },
  });
  save([...rows, ...rows].reverse());
  assert.equal(JSON.stringify(generate(directory, root)), JSON.stringify(map));
});

test("assertion failures stay visible and interrupted runs cannot generate maps", (context) => {
  const { directory, root, write } = fixture(context);
  write("raw/electron-runner.json", JSON.stringify({ status: 1 }));
  assert.equal(generate(directory, root).testExitCode, 1);
  write("raw/electron-runner.json", JSON.stringify({ status: null, signal: "SIGTERM" }));
  assert.throws(() => generate(directory, root), /Incomplete/);
});

test("nested zero-count functions and branches exclude unexecuted sources", () => {
  const points = [
    [0, "a"],
    [1, "b"],
    [3, "c"],
    [4, "d"],
    [5, "e"],
    [7, "f"],
  ];
  const ranges = [
    [3, 4, true],
    [1, 5, false],
    [0, 7, true],
  ];
  assert.deepEqual([...executedSources(points, ranges)], ["a", "c", "e"]);
});

test("reject unknown build paths and sources, ignore vendor mappings", (context) => {
  const { root, write } = fixture(context);
  const lookup = sourceIndex(root);
  assert.throws(() => lookup("../outside.js"), /Unknown build path/);
  function remap(source) {
    write(
      "build/renderer/app.js.map",
      JSON.stringify({ version: 3, sources: [source], names: [], mappings: "AAAA" }),
    );
    return lookup("renderer/app.js");
  }
  assert.throws(() => remap("../../other/file.ts"), /Unknown source/);
  assert.throws(() => remap("../../src/missing.ts"), /Unknown source/);
  assert.deepEqual(remap("../../node_modules/vendor/index.js"), []);
});

test("reject missing suite, channel or completion evidence", (context) => {
  const { directory, root, rows, save } = fixture(context);
  save([...rows, { failed: true }]);
  assert.throws(() => generate(directory, root), /Profiler failed/);
  for (const index of rows.keys()) {
    save(rows.filter((_, i) => i !== index));
    assert.throws(() => generate(directory, root), /Missing .* coverage/);
  }
  rmSync(join(directory, "example.test.js.jsonl"));
  assert.throws(() => generate(directory, root), /example.test.js.jsonl/);
  rmSync(join(directory, "electron-runner.json"));
  assert.throws(() => generate(directory, root), /electron-runner.json/);
  rmSync(join(directory, "inputs-at-start"));
  startCapture(directory, false, root).finish({ status: 0 });
  assert.throws(() => generate(directory, root), /inputs-at-start/);
  const capture = startCapture(directory, true, root);
  writeFileSync(join(root, "src/main/app.ts"), "changed mid-run");
  assert.throws(() => capture.finish({ status: 0 }), /changed during run/);
});

test("staleness covers source and test edits, additions and removals", (context) => {
  const { directory, root, write, digest } = fixture(context);
  for (const path of [
    "src/main/app.ts",
    "tests/electron/example.test.js",
    "tests/helpers/new.js",
  ]) {
    write(path, "changed");
    assert.throws(() => generate(directory, root), /Stale/);
    if (path.endsWith("new.js")) rmSync(join(root, path));
    else write(path, path.endsWith(".ts") ? "source" : "test");
    assert.equal(inputDigest(root), digest);
  }
  rmSync(join(root, "tests/electron/example.test.js"));
  assert.notEqual(inputDigest(root), digest);
  assert.throws(() => startCapture(directory, true, root), /empty/);
});

test("coverage is opt-in and the directory stays out of app environments", () => {
  assert.deepEqual(bootstrap(undefined), []);
  const env = { FOOM_ELECTRON_COVERAGE: "test-results/capture" };
  assert.deepEqual(runnerEnvironment(env), env);
  assert.deepEqual(fixtureEnvironment(env), {});
  assert.throws(() => bootstrap("raw", "bad.js"), /suite worker/);
});
