import { appendFileSync, readFileSync } from "node:fs";
import { inspectMap } from "./electron-coverage.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { suiteFiles } from "../tests/electron/test-suites.js";

// Deliberately narrow: new areas require an explicit coverage review here.
const mappings = [
  [
    /^src\/renderer\/preview\//,
    [
      "previews-files",
      "previews-focus",
      "previews-security",
      "previews-agent",
      "previews-composition",
      "previews-reload",
      "previews-move",
    ],
  ],
  [
    /^src\/renderer\/terminal\//,
    [
      "terminal",
      "webgl",
      "workspace-cleanup",
      "workspace-commands",
      "workspace-repositories",
      "workspace-sidebar",
      "workspace-tiles",
      "workspace-windows",
      "previews-files",
      "previews-focus",
      "previews-security",
      "previews-agent",
      "previews-composition",
      "previews-reload",
      "previews-move",
    ],
  ],
  [
    /^src\/renderer\/sound\/(?:volume-control\.tsx|sound-controls\.tsx|recording\.ts)$/,
    [
      "preflight",
      "settings-accessibility",
      "settings-appearance",
      "settings-sound",
      "settings-agents",
      "settings-general",
    ],
  ],
];

export function selectAffected(paths) {
  const suites = new Set();
  if (paths.length === 0) return { full: true, reason: "No changed paths", suites: [] };
  for (const path of [...new Set(paths)].sort()) {
    const mapping = mappings.find(([pattern]) => pattern.test(path));
    if (!mapping) return { full: true, reason: `Unmapped path: ${path}`, suites: [] };
    for (const suite of mapping[1]) suites.add(`${suite}.test.js`);
  }
  return {
    full: false,
    reason: "All changed paths have explicit mappings",
    suites: [...suites].sort(),
  };
}

// Keep historical observations separate from the reviewed mappings used by runners.
export function evidenceChanges(
  base,
  head,
  git = (args) => execFileSync("git", args, { encoding: "utf8" }),
) {
  if (![base, head].every((sha) => typeof sha === "string" && /^[a-f0-9]{40}$/.test(sha)))
    throw new Error("Invalid comparison commits");
  const fields = git([
    "diff",
    "--name-status",
    "--find-renames",
    "-z",
    `${base}...${head}`,
    "--",
  ]).split("\0");
  if (fields.pop() !== "") throw new Error("Incomplete diff");
  const changes = [];
  for (let i = 0; i < fields.length; ) {
    const status = fields[i++];
    const from = /^[RC]/.test(status) ? fields[i++] : undefined;
    const path = fields[i++];
    if (!path || from === "") throw new Error("Incomplete diff");
    changes.push({ status, path, from });
  }
  return changes;
}

const unconditional = [
  [/(^|\/)(package\.json|go\.mod|patches\/|pnpm-workspace\.yaml|\.npmrc)/, "dependency"],
  [/(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|go\.sum)$/, "lockfile"],
  [
    /^(\.nvmrc|\.node-version|\.tool-versions|rust-toolchain.*|scripts\/build-slot\.mjs)$/,
    "toolchain",
  ],
  [
    /^(forge\.config\.|packaging\/|scripts\/(package|maker-|installer|release|macos-sign|entitlements|remote-host-artifacts)|src\/main\/installer\.ts$)/,
    "packaging",
  ],
  [
    /^(tsconfig|.*\.config\.|biome\.json|\.oxlintrc|scripts\/(build|bundle-build|pty-build))/,
    "build configuration",
  ],
  [/^(\.github\/|scripts\/ci-)/, "CI"],
  [/^(tests\/|scripts\/electron-)/, "test harness"],
];

function fallback({ status, path }, covered) {
  if (status === "D") return "deletion";
  if (status.startsWith("R")) return "rename";
  if (status !== "M" && status !== "A") return "unsupported change";
  const rule = unconditional.find(([pattern]) => pattern.test(path));
  if (rule) return rule[1];
  if (!path.startsWith("src/")) return "unknown path";
  if (covered) return;
  if (
    /^src\/(preload|shared)\/|(?:^|[/.-])(?:ipc|security|sandbox|csp)(?:[/.-]|$)|\.html$/i.test(
      path,
    )
  )
    return "unmapped boundary or shared contract";
  return "unmapped source";
}

export function evidencePlan(changes, { suites, stale }) {
  const bySource = new Map();
  for (const suite of Object.keys(suites).sort()) {
    for (const path of suites[suite]) {
      if (!bySource.has(path)) bySource.set(path, []);
      bySource.get(path).push(suite);
    }
  }
  const rows = changes.map((change) => {
    const hits = bySource.get(change.path) ?? [];
    return { ...change, hits, reason: fallback(change, hits.length > 0) };
  });
  const candidates = [...new Set(rows.flatMap(({ hits }) => hits))].sort();
  const full = stale || !rows.length || rows.some(({ reason }) => reason);
  return { stale, full, rows, candidates, bySource, total: Object.keys(suites).length };
}

export function fanOut({ bySource }, files) {
  return files
    .toSorted()
    .map((path) => ({ path, count: bySource.get(path)?.length ?? 0 }))
    .sort((a, b) => b.count - a.count);
}

// Indented code keeps Git filenames inert in Markdown. Escape control characters
// and workflow command markers before mirroring the summary to the step log.
const displayPath = (path) =>
  JSON.stringify(path).replaceAll("::", "\\u003a:").replaceAll("##[", "\\u0023#[");

export function formatEvidence(plan, ranking) {
  const { stale, full, rows, candidates, total } = plan;
  const lines = [
    "### Draft Electron evidence (report only)",
    "",
    stale ? "Stale coverage map — full suite required." : "Coverage map matches this checkout.",
    "",
    full ? "Evidence plan — full suite" : `Evidence plan — ${candidates.length}/${total} suites`,
    "",
  ];
  if (!rows.length) lines.push("    Full suite — no changed paths");
  for (const { path, from, hits, reason } of rows) {
    const name = from ? `${displayPath(from)} → ${displayPath(path)}` : displayPath(path);
    const result = reason ? `full suite (${reason})` : `${hits.length}/${total} suites`;
    lines.push(`    ${name} → ${result}`);
    if (hits.length)
      lines.push(
        hits.length === candidates.length
          ? "        All suites in the union below"
          : `        ${hits.join(", ")}`,
      );
  }
  lines.push(
    "",
    `Map union before fallbacks — ${candidates.length}/${total} suites`,
    "",
    `    ${candidates.join(", ") || "No mapped suites"}`,
  );
  const max = ranking[0]?.count;
  const top = ranking.filter(({ count }) => count === max && count > 0);
  if (top.length) {
    lines.push(
      "",
      `Highest fan-out — ${top.length} files in ${max}/${total} suites (first ${Math.min(10, top.length)} shown)`,
      "",
    );
    for (const { path } of top.slice(0, 10)) lines.push(`    ${displayPath(path)}`);
  }
  lines.push(
    "",
    "Full ranking including zero hits — `node scripts/electron-affected.mjs --fan-out`",
    "",
  );
  return lines.join("\n");
}

function reportEvidence(fanOnly) {
  let report;
  let failure = "invalid or unavailable coverage map";
  try {
    const map = inspectMap(JSON.parse(readFileSync("scripts/electron-coverage-map.json", "utf8")));
    failure = "source inventory unavailable";
    const files = execFileSync("git", ["ls-files", "-z", "--", "src/"], { encoding: "utf8" })
      .split("\0")
      .filter(Boolean);
    let changes = [];
    if (!fanOnly) {
      failure = "comparison unavailable";
      const { base, head } = JSON.parse(
        readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"),
      ).pull_request;
      changes = evidenceChanges(base.sha, head.sha);
    }
    const plan = evidencePlan(changes, map);
    const ranking = fanOut(plan, files);
    if (fanOnly) {
      console.log(map.stale ? "Stale coverage map" : "Current coverage map");
      for (const { path, count } of ranking)
        console.log(`${count}/${plan.total}\t${displayPath(path)}`);
      return;
    }
    report = formatEvidence(plan, ranking);
  } catch (error) {
    if (fanOnly) throw error;
    report = `### Draft Electron evidence (report only)\n\nFull suite — ${failure}.\n`;
  }
  console.log(report);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
}

export function changedPaths(
  base = "origin/main",
  git = (args) => execFileSync("git", args, { encoding: "utf8" }),
) {
  // Resolve before constructing a range; options and revision expressions cannot
  // become arguments to diff. Disable renames so both sides are classified.
  const revision = git(["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`]).trim();
  const ancestor = git(["merge-base", revision, "HEAD"]).trim();
  return [
    ...new Set(
      [
        ...git(["diff", "--name-only", "--no-renames", "-z", ancestor, "HEAD", "--"]).split("\0"),
        ...git(["diff", "--cached", "--name-only", "--no-renames", "-z", "--"]).split("\0"),
        ...git(["diff", "--name-only", "--no-renames", "-z", "--"]).split("\0"),
        ...git(["ls-files", "--others", "--exclude-standard", "-z"]).split("\0"),
      ].filter(Boolean),
    ),
  ].sort();
}

export function runAffected({
  base = "origin/main",
  platform = process.platform,
  env = process.env,
  paths = changedPaths,
  run = spawnSync,
  inventory = suiteFiles().map((file) => file.split(/[\\/]/).at(-1)),
} = {}) {
  if (env.FOOM_ELECTRON_SHARD)
    throw new Error("Affected local runs require FOOM_ELECTRON_SHARD to be unset");
  let selection;
  try {
    selection = selectAffected(paths(base));
  } catch {
    selection = { full: true, reason: `Cannot compare with ${base}`, suites: [] };
  }
  if (selection.suites.some((suite) => !inventory.includes(suite))) {
    selection = { full: true, reason: "Mapped suite missing from inventory", suites: [] };
  }
  console.info(
    `Electron affected: ${selection.full ? "full suite" : selection.suites.join(", ")} (${selection.reason}).`,
  );
  const args = [
    "scripts/electron-tests.mjs",
    ...selection.suites.map((suite) => `--suite=${suite}`),
  ];
  const result =
    platform === "linux"
      ? run("xvfb-run", ["-a", process.execPath, ...args], { stdio: "inherit" })
      : run(process.execPath, args, { stdio: "inherit" });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

// CI receives the reviewed selection from change detection, not shell text.
// Full runs use [] and retain the existing named-test shard plan. Affected draft
// runs use one 1/1 shard per platform so every selected suite executes once.
export function runCI({ env = process.env, run = spawnSync } = {}) {
  if (typeof env.FOOM_CI_ELECTRON_SUITES !== "string")
    throw new Error("Missing FOOM_CI_ELECTRON_SUITES: expected a JSON array of suite filenames");
  let suites;
  try {
    suites = JSON.parse(env.FOOM_CI_ELECTRON_SUITES);
  } catch {
    throw new Error("Invalid FOOM_CI_ELECTRON_SUITES: expected a JSON array of suite filenames");
  }
  if (
    !Array.isArray(suites) ||
    !suites.every((suite) => typeof suite === "string" && /^[a-z-]+\.test\.js$/.test(suite))
  )
    throw new Error("Invalid FOOM_CI_ELECTRON_SUITES: expected a JSON array of suite filenames");
  if (suites.length > 0 && env.FOOM_ELECTRON_SHARD !== "1/1")
    throw new Error("Affected CI runs require shard 1/1");
  const args = [
    "scripts/electron-tests.mjs",
    "--shared-ci-build",
    ...suites.map((suite) => `--suite=${suite}`),
  ];
  console.info(`CI Electron: ${suites.length > 0 ? suites.join(", ") : "full suite"}.`);
  const result = run(process.execPath, args, { stdio: "inherit", env });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length > 3) throw new Error("Usage: pnpm run test:electron:affected [base]");
  if (process.argv[2] === "--report" || process.argv[2] === "--fan-out")
    reportEvidence(process.argv[2] === "--fan-out");
  else
    process.exitCode =
      process.argv[2] === "--ci" ? runCI() : runAffected({ base: process.argv[2] });
}
