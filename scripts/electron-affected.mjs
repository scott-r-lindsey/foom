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
  if (process.argv[2] === "--report" || process.argv[2] === "--fan-out") {
    // Required change detection imports this module even on non-draft runs.
    const { reportEvidence } = await import("./electron-evidence.mjs");
    reportEvidence(process.argv[2] === "--fan-out");
  } else
    process.exitCode =
      process.argv[2] === "--ci" ? runCI() : runAffected({ base: process.argv[2] });
}
