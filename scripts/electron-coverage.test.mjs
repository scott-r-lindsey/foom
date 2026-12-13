import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  bootstrap,
  calls,
  captureBeforeReload,
  install,
  recorder,
} from "../tests/electron/coverage.js";
import { fixtureEnvironment, runnerEnvironment } from "../tests/helpers/environment.js";
import {
  executedSources,
  generate,
  inputDigest,
  inspectMap,
  sourceIndex,
  startCapture,
  validateMap,
} from "./electron-coverage.mjs";

function fixture(context, suite = "example.test.js") {
  const root = mkdtempSync(join(tmpdir(), "foom-coverage-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  function write(path, data) {
    const file = join(root, path);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, data);
  }
  const rows = [];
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
    if (area !== "main") rows.push({ file: `${area}/app.js`, ranges: [[6, 7]] });
  }
  rows.push({ main: ["main/app.js"] });
  write("tests/electron/" + suite, "test");
  write("tests/electron/process-audit.test.js", "test");
  const directory = join(root, "raw");
  function launch(pid, entries = rows) {
    const log = recorder(join(directory, suite), pid);
    for (const entry of entries) log.record(entry);
    log.complete();
  }
  function begin(pids = [1], full = true) {
    const capture = startCapture(directory, full, root);
    write(
      "raw/" + suite + ".launches",
      pids.map((pid) => JSON.stringify({ pid, windowless: false })).join("\n") + "\n",
    );
    return capture;
  }
  function capture() {
    const run = begin();
    launch(1);
    run.finish({ status: 0 });
    return generate(directory, root);
  }
  return { root, directory, write, rows, launch, begin, capture };
}

test("source maps resolve UTF-16 offsets and output is independent of capture order and duplicates", (context) => {
  const { root, directory, rows, capture, begin, launch } = fixture(context);
  const map = capture();
  assert.deepEqual(map, {
    digest: inputDigest(root),
    testExitCode: 0,
    sharedStartup: [],
    conservativeBundles: { "example.test.js": [], "process-audit.test.js": [] },
    suites: {
      "example.test.js": ["src/main/app.ts", "src/preload/app.ts", "src/renderer/app.ts"],
      "process-audit.test.js": [],
    },
  });
  rmSync(directory, { recursive: true });
  const run = begin([2, 1]);
  launch(1);
  launch(2, [rows[1], rows[1], rows[0], rows[2]]);
  run.finish({ status: 0 });
  assert.equal(JSON.stringify(generate(directory, root)), JSON.stringify(map));
});

test("failed, interrupted and focused runs cannot publish coverage", (context) => {
  for (const outcome of [
    { status: 1 },
    { status: null, signal: "SIGTERM" },
    { status: 0, signal: "SIGKILL" },
    { status: 0, error: "failed" },
  ]) {
    const { root, directory, begin, launch, write } = fixture(context);
    const run = begin();
    launch(1);
    run.finish(outcome);
    assert.deepEqual(JSON.parse(readFileSync(join(directory, "failed-run.json"), "utf8")), outcome);
    assert.throws(() => generate(directory, root), /complete.json/);
    write("raw/complete.json", JSON.stringify({ testExitCode: 1, digest: inputDigest(root) }));
    assert.throws(() => generate(directory, root), /successful/);
  }
  const { root, directory, begin, launch } = fixture(context);
  const focused = begin([1], false);
  launch(1);
  focused.finish({ status: 0 });
  assert.throws(() => generate(directory, root), /complete.json/);
});

test("missing later launch, incomplete log and post-run deletion invalidate a multi-launch capture", (context) => {
  const { directory, root, begin, launch, write, rows } = fixture(context);
  const run = begin([1, 2]);
  launch(1);
  assert.throws(() => run.finish({ status: 0 }), /example.test.js.2.jsonl/);
  const file = "raw/example.test.js.2.jsonl";
  write(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  assert.throws(() => run.finish({ status: 0 }), /completion/);
  rmSync(join(root, file));
  launch(2);
  run.finish({ status: 0 });
  generate(directory, root);
  rmSync(join(root, file));
  assert.throws(() => generate(directory, root), /example.test.js.2.jsonl/);
  write("raw/example.test.js.launches", JSON.stringify({ pid: 1, windowless: false }) + "\n");
  assert.throws(() => generate(directory, root), /changed after capture/);
});

test("a modified record invalidates its launch completion even before sealing", (context) => {
  const { directory, begin, launch, write } = fixture(context);
  const run = begin();
  launch(1);
  const file = "example.test.js.1.jsonl";
  write("raw/" + file, readFileSync(join(directory, file), "utf8").replace("6,7", "6,8"));
  assert.throws(() => run.finish({ status: 0 }), /completion/);
});

test("Markdown preview moves include both runtime and heading parser from a best-effort sample", (context) => {
  const { directory, root, write, rows, begin, launch } = fixture(context, "previews-move.test.js");
  const paths = ["src/renderer/preview/runtime.ts", "src/renderer/preview/markdown.ts"];
  for (const path of paths) write(path, "source");
  write("build/preview/markdown.js", "run()");
  // Only runtime has a mapping in the sampled range. Include both first-party sources.
  write(
    "build/preview/markdown.js.map",
    JSON.stringify({
      version: 3,
      sources: [...paths.map((path) => "../../" + path), "../../node_modules/vendor/index.js"],
      names: [],
      mappings: "AAAA",
    }),
  );
  const run = begin();
  launch(1, [{ bundle: "preview/markdown.js" }, ...rows]);
  run.finish({ status: 0 });
  const map = generate(directory, root);
  assert.deepEqual(map.conservativeBundles["previews-move.test.js"], ["preview/markdown.js"]);
  const files = map.suites["previews-move.test.js"];
  for (const path of paths) assert.ok(files.includes(path));
  assert.equal(files.length, 5);
});

test("map checks reject failed status, wrong inventory, missing channels and invalid paths", (context) => {
  const { root, capture } = fixture(context);
  const map = capture();
  const check = (suites) => validateMap({ ...map, suites }, root);
  assert.throws(() => validateMap({ ...map, testExitCode: 1 }, root), /successful/);
  assert.throws(() => check({ "process-audit.test.js": [] }), /inventory/);
  assert.throws(() => check({ ...map.suites, "other.test.js": [] }), /inventory/);
  const paths = map.suites["example.test.js"];
  for (const invalid of [
    null,
    [],
    ...paths.map((path) => paths.filter((entry) => entry !== path)),
    [...paths].reverse(),
    [...paths, paths.at(-1)],
    ...["src/unknown.ts", "src/../outside.ts", "src/main/missing.ts", 42].map((path) =>
      [...paths, path].sort(),
    ),
  ])
    assert.throws(() => check({ ...map.suites, "example.test.js": invalid }));
  assert.throws(
    () => check({ ...map.suites, "process-audit.test.js": paths }),
    /Invalid source list/,
  );
});

test("main inspector retains a function starting at zero and drops import calls and wrappers", (context) => {
  const { root, write } = fixture(context);
  const app = new EventEmitter();
  app.getAppPath = () => root;
  const prefix = join(root, "example.test.js");
  const load = createRequire(join(root, "build/main/main.js"));
  write("build/main/import.js", "const initialize = () => 42; initialize();");
  write("build/main/late.js", "module.exports = () => 42;");
  write("build/main/called.js", "function run() {return 43;} module.exports = run;");
  install({ app }, prefix);
  try {
    load("./import.js");
    const run = load("./called.js");
    app.emit("coverage-entry");
    load("./late.js");
    run();
  } finally {
    app.emit("quit");
  }
  const [record] = readFileSync(`${prefix}.${process.pid}.jsonl`, "utf8").split("\n");
  assert.deepEqual(JSON.parse(record).main, ["main/called.js"]);
});

test("reload retains the old document's handler while discarding the new imports", async (context) => {
  const { root } = fixture(context);
  const prefix = join(root, "reload.test.js");
  const app = new EventEmitter();
  app.getAppPath = () => root;
  const window = new EventEmitter();
  const contents = new EventEmitter();
  window.webContents = contents;
  contents.isOffscreen = () => false;
  contents.isDestroyed = () => false;
  contents.getURL = () => "app://bundle/index.html";
  const client = new EventEmitter();
  contents.debugger = client;
  client.attach = () => {};
  let result = [];
  client.sendCommand = async (method) => {
    if (method === "Debugger.resume") client.emit("resumed");
    if (method === "Profiler.takePreciseCoverage") {
      const snapshot = result;
      result = [];
      return { result: snapshot };
    }
  };
  const sample = (scriptId, startOffset) => ({
    scriptId,
    functions: [{ ranges: [{ startOffset, endOffset: startOffset + 3, count: 1 }] }],
  });
  async function enter(scriptId, previous = []) {
    client.emit("message", null, "Debugger.scriptParsed", {
      scriptId,
      url: "app://bundle/renderer.js",
      length: 100,
    });
    result = [...previous, sample(scriptId, 10)];
    const resumed = once(client, "resumed");
    client.emit("message", null, "Debugger.paused", { callFrames: [{ location: { scriptId } }] });
    await resumed;
    result = [sample(scriptId, 20)];
    await contents.listeners("did-finish-load")[0]();
  }
  install({ app }, prefix);
  try {
    app.emit("coverage-entry");
    app.emit("browser-window-created", null, window);
    await enter("first");
    // A handler runs before reload, another while the new document loads.
    result = [sample("first", 30)];
    const page = { reload: () => enter("second", [sample("first", 40)]) };
    const playwright = new EventEmitter();
    playwright.windows = () => [page];
    playwright.browserWindow = async () => ({
      evaluate: (fn) => fn(window),
      dispose: () => {},
    });
    captureBeforeReload(playwright);
    await page.reload();
  } finally {
    app.emit("quit");
  }
  const records = readFileSync(`${prefix}.${process.pid}.jsonl`, "utf8")
    .trim()
    .split("\n")
    .map(JSON.parse);
  assert.deepEqual(
    records.filter((row) => row.file).map((row) => [row.startup, row.ranges]),
    [
      [true, [[20, 23]]],
      [false, [[30, 33]]],
      [false, [[40, 43]]],
      [true, [[20, 23]]],
    ],
  );
});

test("script wrappers, their positive blocks and uncalled functions are not calls", () => {
  const wrapper = {
    ranges: [
      { startOffset: 0, endOffset: 100, count: 1 },
      { startOffset: 3, endOffset: 80, count: 1 },
    ],
  };
  const unused = { ranges: [{ startOffset: 12, endOffset: 50, count: 0 }] };
  assert.deepEqual(
    calls([wrapper, unused], () => 100),
    [],
  );
  const arrow = { functionName: "", ranges: [{ startOffset: 60, endOffset: 75, count: 2 }] };
  // A later snapshot can omit the wrapper. Do not skip its first real call.
  for (const functions of [[wrapper, unused, arrow], [arrow]]) {
    const ranges = calls(functions, () => 100);
    assert.deepEqual(ranges, [[60, 75]]);
    const points = [
      [3, "import"],
      [12, "unused"],
      [61, "called"],
      [75, "next"],
    ];
    const result = executedSources({ points, code: " ".repeat(100) }, ranges);
    assert.deepEqual([...result.files], ["called"]);
    assert.equal(result.unresolved, false);
  }
});

test("only the calling suite gets the feature, both retain shared bootstrap", (context) => {
  const { root, directory, write, rows, begin, launch } = fixture(context);
  const second = "other.test.js";
  write("tests/electron/" + second, "test");
  write("src/renderer/feature.ts", "source");
  write(
    "build/renderer/app.js.map",
    JSON.stringify({
      version: 3,
      sources: ["../../src/renderer/app.ts", "../../src/renderer/feature.ts"],
      names: [],
      mappings: ";AAAA,ECAA",
    }),
  );
  rows[2].startupMain = ["main/app.js"];
  rows[2].main = [];
  const run = begin();
  const feature = { ranges: [{ startOffset: 8, endOffset: 10, count: 1 }] };
  launch(1, [{ file: "renderer/app.js", ranges: calls([feature], () => 12) }, ...rows]);
  write("raw/" + second + ".launches", JSON.stringify({ pid: 2, windowless: false }) + "\n");
  const log = recorder(join(directory, second), 2);
  for (const row of rows) log.record(row);
  log.complete();
  run.finish({ status: 0 });
  const map = generate(directory, root);
  assert.deepEqual(map.sharedStartup, ["src/main/app.ts"]);
  assert.ok(map.suites["example.test.js"].includes("src/renderer/feature.ts"));
  assert.ok(!map.suites[second].includes("src/renderer/feature.ts"));
  assert.throws(
    () => validateMap({ ...map, sharedStartup: ["src/renderer/feature.ts"] }, root),
    /shared startup/,
  );
});

test("renderer calls with no source attribution conservatively include the bundle", (context) => {
  const { rows, capture } = fixture(context);
  rows[1].ranges = [[8, 10]];
  const map = capture();
  assert.deepEqual(map.conservativeBundles["example.test.js"], ["renderer/app.js"]);
  assert.ok(map.suites["example.test.js"].includes("src/renderer/app.ts"));
});

test("one mapped call cannot mask an unresolved call in the same renderer", (context) => {
  const { write, rows, capture } = fixture(context);
  write("src/renderer/other.ts", "source");
  write(
    "build/renderer/app.js.map",
    JSON.stringify({
      version: 3,
      sources: ["../../src/renderer/app.ts", "../../src/renderer/other.ts"],
      names: [],
      mappings: ";AAAA,IAAA",
    }),
  );
  rows[1].ranges.push([8, 10]);
  const map = capture();
  assert.deepEqual(map.conservativeBundles["example.test.js"], ["renderer/app.js"]);
  assert.ok(map.suites["example.test.js"].includes("src/renderer/other.ts"));
});

test("invalid mapping indices and generated positions fail closed", (context) => {
  const { root, write } = fixture(context);
  for (const mappings of ["ACAA", "AAAAA", "yBAAA", ";;AAAA", "AACA", "AAAyB"]) {
    write(
      "build/renderer/app.js.map",
      JSON.stringify({
        version: 3,
        sources: ["../../src/renderer/app.ts"],
        names: [],
        mappings,
      }),
    );
    assert.throws(
      () => sourceIndex(root)("renderer/app.js"),
      /Invalid (source map segment|generated line)/,
    );
  }
});

test("only the generated getter in the esbuild preamble is exempt from fallback", () => {
  const code = "{get:()=>t[r],enumerable:true};call()";
  const index = { code, points: [[code.indexOf("call"), "app"]] };
  assert.equal(executedSources(index, [[5, 13]]).unresolved, false);
  assert.equal(executedSources(index, [[6, 13]]).unresolved, true);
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
  const vendor = remap("../../node_modules/vendor/index.js");
  assert.deepEqual(vendor.sources, []);
  assert.deepEqual(executedSources(vendor, [[0, 2]]), { files: new Set(), unresolved: false });
});

test("one complete launch cannot hide another launch's missing channel or profiler failure", (context) => {
  for (const missing of [0, 1, 2, "error"]) {
    const { begin, launch, rows } = fixture(context);
    const run = begin([1, 2]);
    launch(1);
    launch(
      2,
      missing === "error" ? [{ failed: true }, ...rows] : rows.filter((_, i) => i !== missing),
    );
    assert.throws(
      () => run.finish({ status: 0 }),
      missing === "error" ? /Profiler failed/ : /Missing .* coverage/,
    );
  }
});
test("inputs cannot change mid-run", (context) => {
  const { begin, write } = fixture(context);
  const capture = begin();
  write("src/main/app.ts", "changed mid-run");
  assert.throws(() => capture.finish({ status: 0 }), /changed during run/);
});

test("staleness covers source and test edits, additions and removals", (context) => {
  const { directory, root, write, capture } = fixture(context);
  const map = capture();
  const { digest } = map;
  assert.equal(inspectMap(map, root).stale, false);
  for (const path of [
    "src/main/app.ts",
    "tests/electron/example.test.js",
    "tests/helpers/new.js",
  ]) {
    write(path, "changed");
    assert.throws(() => generate(directory, root), /Stale/);
    assert.throws(() => validateMap(map, root), /Stale/);
    assert.deepEqual(inspectMap(map, root), { stale: true, suites: map.suites });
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
