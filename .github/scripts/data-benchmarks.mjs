import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertMeasurementBudgets,
  measurementBudgets,
  measurementReport,
  workload,
} from "../../tests/electron/sqlite-measurements.js";

// The shard running the named case can change. Keep artifacts separate so
// duplicate reports cannot overwrite one another during download.
const runners = { linux: "ubuntu-24.04", darwin: "macos-15", win32: "windows-2025" };

function readReport(platform, path) {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(raw.platform, platform, "Wrong SQLite benchmark platform");
  assert.deepEqual(raw.workload, workload, "Wrong SQLite benchmark workload");
  // Never trust a precomputed percentile or an enforcement flag in the artifact.
  return measurementReport(
    {
      coldStartToFirstView: raw.coldStartToFirstView?.samplesMs,
      writeToView: raw.writeToView?.samplesMs,
    },
    measurementBudgets(platform),
  );
}

export function checkBenchmarks(directory, local = false) {
  const reports = [];
  for (const [platform, runner] of Object.entries(runners)) {
    if (local && platform !== process.platform) continue;
    const file = `data-sqlite-measurements-${platform}.json`;
    const paths = local
      ? [file]
      : globSync(`electron-results-${runner}-*/${file}`, { cwd: directory });
    assert.equal(
      paths.length,
      1,
      `Expected one SQLite benchmark for ${platform}, found ${paths.length}`,
    );
    const report = readReport(platform, join(directory, paths[0]));
    reports.push({ platform, report });
    for (const [metric, budget] of Object.entries(report.budgets)) {
      console.log(
        `${platform} ${metric} p95 ${report[metric].p95Ms} ms, budget ${budget.p95Ms} ms, gap ${budget.gapMs} ms (${budget.enforced ? "required" : "report only"})`,
      );
    }
  }
  assert.ok(reports.length, "Unsupported benchmark platform");
  for (const { platform, report } of reports) assertMeasurementBudgets(platform, report);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const local = process.argv[2] === "--local";
  checkBenchmarks(local ? "test-results" : process.argv[2], local);
}
