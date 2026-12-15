import { expect, test } from "vitest";
import {
  assertMeasurementBudgets,
  measurementBudgets,
  measurementReport,
  runMeasurementChild,
  workload,
} from "../electron/sqlite-measurements.js";

test("SQLite benchmarks preserve the approved workload and warm-up exclusions", () => {
  expect(workload).toEqual({
    coldStartSamples: 10,
    writeSamples: 50,
    warmupWritesPerProcess: 2,
    measuredWritesPerProcess: 5,
    repositories: 1000,
    pageSize: 100,
  });
});

const samples = {
  coldStartToFirstView: Array<number>(10).fill(600),
  writeToView: [...Array<number>(47).fill(3), 48, 100, 200],
};

test.each([
  { platform: "linux", cold: true, write: true },
  { platform: "darwin", cold: false, write: true },
  { platform: "win32", cold: false, write: false },
])("SQLite applies approved platform budgets on $platform", ({ platform, cold, write }) => {
  const report = measurementReport(samples, measurementBudgets(platform));
  expect(report).toMatchObject({
    coldStartToFirstView: { p50Ms: 600, p95Ms: 600, samplesMs: samples.coldStartToFirstView },
    writeToView: { p50Ms: 3, p95Ms: 48, samplesMs: samples.writeToView },
    budgets: {
      coldStartToFirstView: { p95Ms: 500, enforced: cold, gapMs: 100 },
      writeToView: { p95Ms: 25, enforced: write, gapMs: 23 },
    },
  });
  const check = (coldMs: number, writeMs: number) => () => {
    assertMeasurementBudgets(
      platform,
      measurementReport(
        {
          coldStartToFirstView: [...Array<number>(9).fill(100), coldMs],
          writeToView: [100, writeMs, 200, ...Array<number>(47).fill(3)],
        },
        measurementBudgets(platform),
      ),
    );
  };
  expect(check(500, 25)).not.toThrow();
  const slowCold = check(500.01, 25);
  const slowWrite = check(500, 25.01);
  if (cold)
    expect(slowCold).toThrow(
      `SQLite coldStartToFirstView on ${platform}: measured p95 500.01 ms exceeds approved p95 budget 500 ms`,
    );
  else expect(slowCold).not.toThrow();
  if (write)
    expect(slowWrite).toThrow(
      `SQLite writeToView on ${platform}: measured p95 25.01 ms exceeds approved p95 budget 25 ms`,
    );
  else expect(slowWrite).not.toThrow();
});

test("SQLite measurements still require complete finite samples", () => {
  const budgets = measurementBudgets("linux");
  expect(() => measurementReport({ ...samples, coldStartToFirstView: [] }, budgets)).toThrow(
    "Wrong SQLite coldStartToFirstView sample count",
  );
  expect(() => measurementReport({ ...samples, writeToView: [3] }, budgets)).toThrow(
    "Wrong SQLite writeToView sample count",
  );
  expect(() => measurementReport({ ...samples, writeToView: undefined }, budgets)).toThrow(
    "Missing SQLite writeToView samples",
  );
  for (const value of [NaN, Infinity, null]) {
    expect(() =>
      measurementReport(
        { ...samples, writeToView: [value, ...samples.writeToView.slice(1)] },
        budgets,
      ),
    ).toThrow("Invalid SQLite writeToView sample");
  }
});

test("SQLite measurements reject malformed budgets", () => {
  const budgets = measurementBudgets("linux");
  expect(() => measurementReport(samples, {})).toThrow("Invalid SQLite measurement budgets");
  for (const writeToView of [
    undefined,
    { p95Ms: 25 },
    { p95Ms: Infinity, enforced: false },
    { p95Ms: 0, enforced: false },
    { p95Ms: 25, enforced: "false" },
    { p95Ms: 25, enforced: false, extra: true },
  ]) {
    expect(() => measurementReport(samples, { ...budgets, writeToView })).toThrow(
      "Invalid SQLite writeToView budget",
    );
  }
});

test("SQLite measurement child drops warm-ups and retains all timed writes", async () => {
  const result = await runMeasurementChild(
    process.execPath,
    [
      "-e",
      'console.log("SQLITE_MEASUREMENT " + JSON.stringify({firstViewAt: performance.timeOrigin + performance.now(), writeToViewMs: [99, 98, 3, 4, 5, 6, 7]}))',
    ],
    {},
  );
  expect(result.coldStartMs).toBeGreaterThan(0);
  expect(result.writeToViewMs).toEqual([3, 4, 5, 6, 7]);
});

test.each([
  ["process.exitCode = 2", "Command failed"],
  ['console.log("no measurement")', "Missing SQLite measurement result"],
  ['console.log("SQLITE_MEASUREMENT null")', "Invalid SQLite first-view timestamp"],
  ['console.log("SQLITE_MEASUREMENT {}")', "Invalid SQLite first-view timestamp"],
  [
    'console.log(\'SQLITE_MEASUREMENT {"firstViewAt":1,"writeToViewMs":[0]}\')',
    "Wrong SQLite child writeToView sample count",
  ],
  [
    'console.log(\'SQLITE_MEASUREMENT {"firstViewAt":1,"writeToViewMs":[null,0,0,0,0,0,0]}\')',
    "Invalid SQLite child writeToView sample",
  ],
])("SQLite measurement child fails for %s", async (script, error) => {
  await expect(runMeasurementChild(process.execPath, ["-e", script], {})).rejects.toThrow(error);
});
