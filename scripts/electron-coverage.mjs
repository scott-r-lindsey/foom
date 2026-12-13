import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { suiteFiles } from "../tests/electron/test-suites.js";

const output = "scripts/electron-coverage-map.json";
const buildPath = /^(?:[\w-]+\/)+[\w.-]+\.js$/;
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
      const { main, startupMain = [] } = rows.at(-1);
      const windows = rows.slice(0, -1);
      if (
        !Array.isArray(main) ||
        !Array.isArray(startupMain) ||
        ![...main, ...startupMain].some((path) => path.startsWith("main/")) ||
        windows.some((row) => row.main)
      )
        throw new Error(`Missing main coverage: ${file}`);
      if (!windowless) {
        requireChannels(
          [...main, ...startupMain, ...windows.map((row) => row.bundle ?? row.file)],
          file,
          "",
        );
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

// Each range is one called function, never an enclosing script or block.
// Use the first mapped token inside it, without crediting nested functions.
export function executedSources({ points, code }, ranges) {
  let unresolved = false;
  const files = new Set();
  for (const [start, end] of ranges) {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      start >= end ||
      end > code.length
    )
      throw new Error("Invalid function range");
    let low = 0;
    let high = points.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (points[mid][0] < start) low = mid + 1;
      else high = mid;
    }
    const point = points[low];
    if (point && point[0] < end && point[1] !== undefined) {
      // null is an explicit node_modules mapping.
      if (point[1] !== null) files.add(point[1]);
      continue;
    }
    // esbuild emits a live-binding getter in the unmapped interop preamble.
    // Recognize just that generated function, never arbitrary mapping gaps.
    if (
      low === 0 &&
      point &&
      end <= point[0] &&
      code.slice(start - 5, start) === "{get:" &&
      /^\(\)=>[\w$]+\[[\w$]+\]$/.test(code.slice(start, end)) &&
      code.startsWith(",enumerable:", end)
    )
      continue;
    unresolved = true;
  }
  return { files, unresolved };
}

export function sourceIndex(root) {
  // Change detection reads the map before CI installs build dependencies.
  const { decodedMappings, TraceMap } = createRequire(import.meta.url)("@jridgewell/trace-mapping");
  const cache = new Map();
  return (file) => {
    if (cache.has(file)) return cache.get(file);
    if (!buildPath.test(file)) throw new Error(`Unknown build path: ${file}`);
    const script = join(root, "build", file);
    const map = new TraceMap(readFileSync(script + ".map", "utf8"));
    const sources = map.resolvedSources.map((source) => {
      const path = portable(relative(root, resolve(dirname(script), source)));
      if (path.startsWith("node_modules/")) return null;
      if (
        !path.startsWith("src/") ||
        !lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile()
      )
        throw new Error(`Unknown source: ${path}`);
      return path;
    });
    const originals = sources.map((path) =>
      path ? readFileSync(join(root, path), "utf8").split("\n") : null,
    );
    const points = [];
    const code = readFileSync(script, "utf8");
    const lines = code.split("\n");
    let start = 0;
    for (const [line, segments] of decodedMappings(map).entries()) {
      if (line >= lines.length) throw new Error(`Invalid generated line: ${file}`);
      for (const segment of segments) {
        const [column, id, originalLine, originalColumn, name] = segment;
        const original = originals[id];
        if (
          ![1, 4, 5].includes(segment.length) ||
          !segment.every((value) => Number.isSafeInteger(value) && value >= 0) ||
          column > lines[line].length ||
          (id !== undefined && id >= sources.length) ||
          (original &&
            (originalLine >= original.length || originalColumn > original[originalLine].length)) ||
          (name !== undefined && name >= map.names.length)
        )
          throw new Error(`Invalid source map segment: ${file}`);
        points.push([start + column, sources[id]]);
      }
      start += lines[line].length + 1;
    }
    const entry = { code, points, sources: sources.filter(Boolean) };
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
  if (
    !Array.isArray(map.sharedStartup) ||
    !map.sharedStartup.every(
      (file, i) => typeof file === "string" && (!i || file > map.sharedStartup[i - 1]),
    ) ||
    !map.conservativeBundles ||
    Object.keys(map.conservativeBundles).length !== names.length
  )
    throw new Error("Invalid coverage attribution");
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
    const bundles = map.conservativeBundles[suite];
    if (
      !Array.isArray(bundles) ||
      (suite === auditSuite && bundles.length) ||
      !bundles.every(
        (file, i) =>
          typeof file === "string" && buildPath.test(file) && (!i || file > bundles[i - 1]),
      )
    )
      throw new Error(`Invalid conservative bundles: ${suite}`);
    if (suite !== auditSuite) {
      requireChannels(paths, suite);
      if (!map.sharedStartup.every((file) => paths.includes(file)))
        throw new Error(`Missing shared startup source: ${suite}`);
    }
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
  const names = inventory(root);
  const sets = () => new Map(names.map((name) => [name, new Set()]));
  const hits = sets();
  const startup = sets();
  const conservative = sets();
  const actual = readCapture(directory, root, (suite, rows, windowless) => {
    const sources = new Set();
    function include(bundle) {
      const paths = lookup(bundle).sources;
      if (!paths.length) throw new Error(`Missing bundle mapping: ${bundle}`);
      conservative.get(suite).add(bundle);
      for (const source of paths) sources.add(source);
    }
    const observed = new Set();
    const mapped = new Set();
    for (const { main, startupMain = [], file, ranges, bundle, startup: loading } of rows) {
      if (main) {
        for (const script of [...startupMain, ...main]) {
          const [source, extra] = lookup(script).sources;
          if (!source) throw new Error(`Missing main mapping: ${script}`);
          if (extra) include(script);
          else {
            sources.add(source);
            if (startupMain.includes(script)) startup.get(suite).add(source);
          }
        }
      } else if (bundle) include(bundle);
      else {
        const attribution = executedSources(lookup(file), ranges);
        observed.add(file);
        if (attribution.unresolved) include(file);
        if (attribution.files.size) mapped.add(file);
        for (const source of attribution.files) {
          sources.add(source);
          if (loading) startup.get(suite).add(source);
        }
      }
    }
    for (const file of observed) if (!mapped.has(file)) include(file);
    if (!windowless) requireChannels([...sources], suite);
    for (const path of sources) hits.get(suite).add(path);
  });
  if (!isDeepStrictEqual(files, actual)) throw new Error("Coverage files changed after capture");
  const sorted = (sets) =>
    Object.fromEntries([...sets].map(([name, set]) => [name, [...set].sort()]));
  startup.delete(auditSuite);
  const sharedStartup = [...startup.values()].reduce((a, b) => a.intersection(b));
  return validateMap(
    {
      digest,
      testExitCode,
      sharedStartup: [...sharedStartup].sort(),
      conservativeBundles: sorted(conservative),
      suites: sorted(hits),
    },
    root,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3)
    throw new Error("Usage: node scripts/electron-coverage.mjs DIR | --check");
  if (process.argv[2] === "--check") {
    validateMap(JSON.parse(readFileSync(output, "utf8")));
  } else writeFileSync(output, JSON.stringify(generate(process.argv[2]), null, 2) + "\n");
}
