import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { suiteFiles } from "../tests/electron/test-suites.js";

const output = "scripts/electron-coverage-map.json";
const portable = (path) => path.split(sep).join("/");

export function inputDigest(root = ".") {
  const hash = createHash("sha256");
  function visit(directory) {
    for (const name of readdirSync(join(root, directory)).sort()) {
      const file = directory + "/" + name;
      const stat = lstatSync(join(root, file));
      if (stat.isDirectory()) visit(file);
      else if (stat.isFile()) {
        const bytes = readFileSync(join(root, file));
        hash.update(JSON.stringify([file, bytes.length])).update(bytes);
      } else throw new Error(`Unexpected input: ${file}`);
    }
  }
  for (const directory of ["src", "tests"]) visit(directory);
  return hash.digest("hex");
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const auditSuite = "process-audit.test.js";
const inventory = (root) => suiteFiles(join(root, "tests/electron")).map((path) => basename(path));

function requireChannels(paths, label, prefix = "src/") {
  for (const area of ["main", "preload", "renderer"]) {
    if (!paths.some((file) => file.startsWith(`${prefix}${area}/`)))
      throw new Error(`Missing ${area} coverage: ${label}`);
  }
}

// Each worker records expected PIDs separately from the application. Even a
// clean cut at the end of an earlier launch must fail before a seal is issued.
function readCapture(directory, root, visit) {
  const seals = {};
  function read(name) {
    const data = readFileSync(join(directory, name));
    seals[name] = sha256(data);
    return data.toString("utf8");
  }
  for (const suite of inventory(root)) {
    if (suite === auditSuite) continue;
    const launches = read(suite + ".launches")
      .trimEnd()
      .split("\n")
      .map(JSON.parse);
    const seen = new Set();
    for (const { pid, windowless } of launches) {
      if (
        !Number.isSafeInteger(pid) ||
        pid <= 0 ||
        seen.has(pid) ||
        typeof windowless !== "boolean" ||
        (windowless && suite !== "workspace-windows.test.js")
      )
        throw new Error(`Invalid launch: ${suite}`);
      seen.add(pid);
      const file = `${suite}.${pid}.jsonl`;
      const data = read(file);
      const split = data.lastIndexOf("\n", data.length - 2) + 1;
      const body = data.slice(0, split);
      const end = JSON.parse(data.slice(split));
      if (!data.endsWith("\n") || end.pid !== pid || end.sha256 !== sha256(body))
        throw new Error(`Invalid launch completion: ${file}`);
      const rows = body.trimEnd().split("\n").map(JSON.parse);
      if (rows.some((row) => row.failed)) throw new Error(`Profiler failed: ${file}`);
      const main = rows.at(-1)?.main;
      const windows = rows.slice(0, -1);
      if (
        !Array.isArray(main) ||
        !main.some((path) => path.startsWith("main/")) ||
        windows.some((row) => row.main)
      )
        throw new Error(`Missing main coverage: ${file}`);
      if (!windowless) {
        requireChannels([...main, ...windows.map((row) => row.bundle ?? row.file)], file, "");
      } else if (windows.length) throw new Error(`Unexpected window coverage: ${file}`);
      visit?.(suite, rows, windowless);
    }
  }
  const actual = readdirSync(directory).filter(
    (name) => name.endsWith(".launches") || name.endsWith(".jsonl"),
  );
  if (actual.length !== Object.keys(seals).length) throw new Error("Unexpected coverage files");
  return seals;
}

export function startCapture(directory, full, root = ".") {
  mkdirSync(directory, { recursive: true });
  if (readdirSync(directory).length) throw new Error("Use an empty coverage directory");
  const digest = inputDigest(root);
  return {
    finish(outcome) {
      if (!full) return;
      if (outcome.status !== 0 || outcome.signal || outcome.error) {
        writeFileSync(join(directory, "failed-run.json"), JSON.stringify(outcome));
        return;
      }
      if (inputDigest(root) !== digest) throw new Error("Coverage inputs changed during run");
      const files = readCapture(directory, root);
      writeFileSync(
        join(directory, "complete.json"),
        JSON.stringify({ digest, testExitCode: outcome.status, files }),
      );
    },
  };
}

// V8 reports nested function/block ranges, including zero-count holes inside
// executed scripts. At each mapped UTF-16 offset only the innermost range wins.
export function executedSources(points, ranges) {
  const files = new Set();
  const pending = ranges.toSorted((a, b) => a[0] - b[0] || b[1] - a[1]);
  const stack = [];
  let index = 0;
  for (const [offset, file] of points) {
    while (pending[index]?.[0] <= offset) stack.push(pending[index++]);
    while (stack.at(-1)?.[1] <= offset) stack.pop();
    if (stack.at(-1)?.[2]) files.add(file);
  }
  return files;
}

export function sourceIndex(root) {
  // Change detection reads the map before CI installs build dependencies.
  const { decodedMappings, TraceMap } = createRequire(import.meta.url)("@jridgewell/trace-mapping");
  const cache = new Map();
  return (file) => {
    if (cache.has(file)) return cache.get(file);
    if (!/^(?:[\w-]+\/)+[\w.-]+\.js$/.test(file)) throw new Error(`Unknown build path: ${file}`);
    const script = join(root, "build", file);
    const map = new TraceMap(readFileSync(script + ".map", "utf8"));
    const sources = map.resolvedSources.map((source) => {
      const path = portable(relative(root, resolve(dirname(script), source)));
      if (path.startsWith("node_modules/")) return;
      if (
        !path.startsWith("src/") ||
        !lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile()
      )
        throw new Error(`Unknown source: ${path}`);
      return path;
    });
    const points = [];
    const lines = readFileSync(script, "utf8").split("\n");
    let start = 0;
    for (const [line, segments] of decodedMappings(map).entries()) {
      for (const [column, id] of segments) {
        if (sources[id]) points.push([start + column, sources[id]]);
      }
      start += lines[line].length + 1;
    }
    const entry = { points, sources: sources.filter(Boolean) };
    cache.set(file, entry);
    return entry;
  };
}

export function inspectMap(map, root = ".") {
  if (map?.testExitCode !== 0) throw new Error("Expected successful Electron run");
  if (typeof map.digest !== "string" || !/^[a-f0-9]{64}$/.test(map.digest))
    throw new Error("Invalid coverage digest");
  const stale = map.digest !== inputDigest(root);
  // Historical evidence can reference files or suites removed since capture.
  const names = stale ? Object.keys(map.suites ?? {}) : inventory(root);
  if (
    !map.suites ||
    !names.length ||
    names.some((name) => !/^[a-z0-9-]+\.test\.js$/.test(name)) ||
    Object.keys(map.suites).length !== names.length ||
    !names.every((name) => Object.hasOwn(map.suites, name))
  )
    throw new Error("Incorrect suite inventory");
  const checked = new Set();
  for (const [suite, paths] of Object.entries(map.suites)) {
    if (!Array.isArray(paths) || (suite === auditSuite && paths.length))
      throw new Error(`Invalid source list: ${suite}`);
    for (const [index, path] of paths.entries()) {
      if (typeof path !== "string" || (index > 0 && paths[index - 1] >= path))
        throw new Error(`Invalid source order: ${suite}`);
      if (checked.has(path)) continue;
      if (
        !/^src\/(?:[\w-]+\/)+[\w.-]+\.(?:tsx?|json)$/.test(path) ||
        path.endsWith(".d.ts") ||
        (!stale && !lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile())
      )
        throw new Error(`Invalid source path: ${path}`);
      checked.add(path);
    }
    if (suite !== auditSuite) requireChannels(paths, suite);
  }
  return { stale, suites: map.suites };
}

export function validateMap(map, root = ".") {
  if (inspectMap(map, root).stale) throw new Error("Stale Electron coverage map");
  return map;
}

export function generate(directory, root = ".") {
  const { digest, testExitCode, files } = JSON.parse(
    readFileSync(join(directory, "complete.json"), "utf8"),
  );
  if (testExitCode !== 0) throw new Error("Expected successful Electron run");
  if (digest !== inputDigest(root)) throw new Error("Stale coverage inputs");
  const lookup = sourceIndex(root);
  const hits = new Map(inventory(root).map((name) => [name, new Set()]));
  const actual = readCapture(directory, root, (suite, rows, windowless) => {
    const sources = new Set();
    for (const { main, file, ranges, bundle } of rows) {
      if (main) {
        for (const script of main) {
          const source = lookup(script).points[0]?.[1];
          if (!source) throw new Error(`Missing main mapping: ${script}`);
          sources.add(source);
        }
      } else if (bundle) {
        for (const source of lookup(bundle).sources) sources.add(source);
      } else {
        for (const source of executedSources(lookup(file).points, ranges)) sources.add(source);
      }
    }
    if (!windowless) requireChannels([...sources], suite);
    for (const path of sources) hits.get(suite).add(path);
  });
  if (!isDeepStrictEqual(files, actual)) throw new Error("Coverage files changed after capture");
  const suites = Object.fromEntries([...hits].map(([name, set]) => [name, [...set].sort()]));
  return validateMap({ digest, testExitCode, suites }, root);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3)
    throw new Error("Usage: node scripts/electron-coverage.mjs DIR | --check");
  if (process.argv[2] === "--check") {
    validateMap(JSON.parse(readFileSync(output, "utf8")));
  } else writeFileSync(output, JSON.stringify(generate(process.argv[2]), null, 2) + "\n");
}
