import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { decodedMappings, TraceMap } from "@jridgewell/trace-mapping";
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

export function startCapture(directory, full, root = ".") {
  mkdirSync(directory, { recursive: true });
  if (readdirSync(directory).length) throw new Error("Use an empty coverage directory");
  const digest = inputDigest(root);
  if (full) writeFileSync(join(directory, "inputs-at-start"), digest + "\n");
  return {
    finish(outcome) {
      if (inputDigest(root) !== digest) throw new Error("Coverage inputs changed during run");
      // Keep the real exit status alongside raw evidence, including assertion failures.
      if (full && !outcome.signal && !outcome.error && outcome.status !== null)
        writeFileSync(join(directory, "electron-runner.json"), JSON.stringify(outcome, null, 2));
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
    cache.set(file, points);
    return points;
  };
}

export function generate(directory, root = ".") {
  const digest = readFileSync(join(directory, "inputs-at-start"), "utf8").trim();
  const { status: testExitCode } = JSON.parse(
    readFileSync(join(directory, "electron-runner.json"), "utf8"),
  );
  if (![0, 1].includes(testExitCode)) throw new Error("Incomplete Electron run");
  if (digest !== inputDigest(root)) throw new Error("Stale coverage inputs");
  const lookup = sourceIndex(root);
  const suites = {};
  for (const path of suiteFiles(join(root, "tests/electron"))) {
    const suite = basename(path);
    // This Windows process enumeration test never starts the application.
    if (suite === "process-audit.test.js") {
      suites[suite] = [];
      continue;
    }
    const files = new Set();
    const data = readFileSync(join(directory, suite + ".jsonl"), "utf8");
    for (const line of data.trim().split("\n")) {
      const { main, file, ranges, failed } = JSON.parse(line);
      if (failed) throw new Error(`Profiler failed: ${suite}`);
      if (main) {
        for (const script of main) {
          const source = lookup(script)[0]?.[1];
          if (!source) throw new Error(`Missing main mapping: ${script}`);
          files.add(source);
        }
      } else {
        for (const source of executedSources(lookup(file), ranges)) files.add(source);
      }
    }
    for (const area of ["main", "renderer", "preload"]) {
      if (![...files].some((file) => file.startsWith(`src/${area}/`)))
        throw new Error(`Missing ${area} coverage: ${suite}`);
    }
    suites[suite] = [...files].sort();
  }
  return { digest, testExitCode, suites };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3)
    throw new Error("Usage: node scripts/electron-coverage.mjs DIR | --check");
  if (process.argv[2] === "--check") {
    if (JSON.parse(readFileSync(output, "utf8")).digest !== inputDigest())
      throw new Error("Stale Electron coverage map");
  } else writeFileSync(output, JSON.stringify(generate(process.argv[2]), null, 2) + "\n");
}
