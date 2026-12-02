import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { pathToFileURL } from "node:url";

import semver from "semver";
import { parse } from "yaml";

const repository = new URL("../", import.meta.url);

const fail = (message) => {
  throw new Error(message);
};
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const nonempty = (value) => typeof value === "string" && value.trim().length > 0;

function findings(report) {
  if (
    !object(report) ||
    !object(report.advisories) ||
    !Array.isArray(report.muted) ||
    report.muted.length !== 0 ||
    report.error ||
    !object(report.metadata?.vulnerabilities)
  )
    fail("Audit failed: invalid audit report.");
  const severities = ["info", "low", "moderate", "high", "critical"];
  const counted = report.metadata.vulnerabilities;
  const counts = severities.map((severity) => counted[severity]);
  const entries = Object.values(report.advisories);
  if (
    Object.keys(counted).length !== severities.length ||
    !severities.every((severity) => Object.hasOwn(counted, severity)) ||
    !counts.every((count) => Number.isSafeInteger(count) && count >= 0) ||
    counts.reduce((sum, count) => sum + count, 0) !== entries.length
  )
    fail("Audit failed: invalid audit report.");
  for (const entry of entries) {
    if (
      !object(entry) ||
      !/^GHSA-[23456789cfghjmpqrvwx]{4}-[23456789cfghjmpqrvwx]{4}-[23456789cfghjmpqrvwx]{4}$/.test(
        entry.github_advisory_id,
      ) ||
      !nonempty(entry.module_name) ||
      !nonempty(entry.vulnerable_versions) ||
      !Array.isArray(entry.findings) ||
      entry.findings.length === 0 ||
      !entry.findings.every(
        (finding) =>
          object(finding) &&
          nonempty(finding.version) &&
          Array.isArray(finding.paths) &&
          finding.paths.length > 0 &&
          finding.paths.every(nonempty),
      )
    )
      fail("Audit failed: invalid audit report.");
  }
  return entries;
}

const hasKeys = (entry, keys) =>
  object(entry) &&
  Object.keys(entry).length === keys.length &&
  keys.every((key) => Object.hasOwn(entry, key));
const isoDate = (value) =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString().slice(0, 10) === value;
const packageName = (name) =>
  typeof name === "string" && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name);
const range = (value) => nonempty(value) && semver.validRange(value) !== null;

function validateCompatibility(entry, today) {
  const parent = entry.blockingParent;
  if (
    !hasKeys(parent, ["package", "version", "range", "upstreamTracking"]) ||
    !packageName(parent.package) ||
    !packageName(entry.package) ||
    !semver.valid(parent.version) ||
    !range(parent.range) ||
    !range(entry.vulnerableVersions) ||
    !range(entry.patchedVersions) ||
    entry.patchedVersions === "<0.0.0" ||
    !isoDate(entry.userApprovedOn) ||
    entry.userApprovedOn > today ||
    entry.userApprovedOn > entry.expires ||
    Date.parse(entry.expires) - Date.parse(entry.userApprovedOn) > 14 * 86_400_000 ||
    typeof parent.upstreamTracking !== "string" ||
    !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull)\/[1-9]\d*$/.test(
      parent.upstreamTracking,
    )
  )
    fail("Audit failed: malformed exception.");
}

function rangesOverlap(declared, patched) {
  const options = { includePrerelease: true };
  const parent = new semver.Range(declared, options);
  const fix = new semver.Range(patched, options);
  if (!parent.intersects(fix, options)) return false;
  // Require a witness for each candidate intersection. Comparator intervals can
  // touch without containing a version (e.g. >1.0.0 <1.0.1-0).
  for (const parentSet of parent.set) {
    for (const fixSet of fix.set) {
      const bounds = [...parentSet, ...fixSet].map(({ operator, semver: version, value }) =>
        operator === ">" && version.prerelease.length === 0
          ? `>=${semver.inc(version, "prepatch")}`
          : value,
      );
      if (semver.minVersion(bounds.join(" "), options)) return true;
    }
  }
  return false;
}

function readLockfile(rootManifest) {
  try {
    const lock = parse(readFileSync(new URL("pnpm-lock.yaml", rootManifest), "utf8"));
    if (
      lock?.lockfileVersion === "9.0" &&
      hasKeys(lock.importers, ["."]) &&
      object(lock.importers["."]) &&
      object(lock.packages) &&
      object(lock.snapshots)
    )
      return lock;
  } catch {
    // Missing and unparseable lockfiles both invalidate the evidence.
  }
  fail("Audit failed: invalid pnpm lockfile.");
}

function dependencyGraph(lock) {
  const graph = new Map([[".", { parents: new Set() }]]);
  for (const [key, node] of graph) {
    const root = key === ".";
    const snapshot = root ? lock.importers["."] : lock.snapshots[key];
    const dependencies = {
      ...(root ? snapshot.devDependencies : undefined),
      ...snapshot.dependencies,
      ...snapshot.optionalDependencies,
    };
    node.edges = new Map();
    for (const [name, ref] of Object.entries(dependencies)) {
      const resolved = root ? ref?.version : ref;
      const version = typeof resolved === "string" ? resolved.split("(", 1)[0] : undefined;
      const child = `${name}@${resolved}`;
      if (
        !packageName(name) ||
        !semver.valid(version) ||
        !object(lock.packages[`${name}@${version}`]) ||
        !object(lock.snapshots[child])
      )
        fail("Audit failed: missing dependency in pnpm lockfile.");
      const optional = Object.hasOwn(snapshot.optionalDependencies ?? {}, name);
      node.edges.set(name, { name, version, key: child, optional });
      if (!graph.has(child)) graph.set(child, { parents: new Set() });
      graph.get(child).parents.add(key);
    }
  }
  return graph;
}

function checkReportedPaths(entry, finding, graph) {
  for (const path of finding.paths) {
    const [root, ...packages] = path.split(">");
    if (
      root !== "." ||
      packages.at(-1) !== entry.package ||
      packages.at(-2) !== entry.blockingParent.package ||
      !packages.every(packageName)
    )
      fail("Audit failed: unexcepted dependency path.");
    let key = root;
    let edge;
    for (const name of packages) {
      edge = graph.get(key).edges.get(name);
      if (!edge) fail("Audit failed: missing dependency in pnpm lockfile.");
      key = edge.key;
    }
    if (edge.version !== finding.version)
      fail("Audit failed: advisory finding disagrees with pnpm lockfile.");
  }
}

function installedDependency(edge, parentManifest) {
  let manifest;
  let installed;
  try {
    manifest = pathToFileURL(findPackageJSON(edge.name, parentManifest));
    installed = JSON.parse(readFileSync(manifest, "utf8"));
  } catch {
    fail("Audit failed: missing installed dependency.");
  }
  if (installed?.name !== edge.name || installed.version !== edge.version)
    fail("Audit failed: installed dependency disagrees with pnpm lockfile.");
  return { key: edge.key, manifest, installed };
}

function checkBlockingParent(entry, edge, installed) {
  const parent = entry.blockingParent;
  if (installed?.name !== parent.package) fail("Audit failed: unexcepted dependency path.");
  // pnpm v9 stores resolved versions. The matching manifest supplies the
  // declaration, with optionalDependencies taking precedence over dependencies.
  const optional = Object.hasOwn(installed.optionalDependencies ?? {}, edge.name);
  const declared = (optional ? installed.optionalDependencies : installed.dependencies)?.[
    edge.name
  ];
  if (
    installed.version !== parent.version ||
    optional !== edge.optional ||
    declared !== parent.range ||
    !semver.satisfies(edge.version, declared) ||
    rangesOverlap(declared, entry.patchedVersions)
  )
    fail("Audit failed: stale blocking parent or compatible patched release.");
  const repo =
    typeof installed.repository === "string" ? installed.repository : installed.repository?.url;
  const slug =
    /^(?:(?:git\+)?https?:\/\/github\.com\/|git:\/\/github\.com\/|github:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(
      repo,
    )?.[1];
  if (!slug || !parent.upstreamTracking.startsWith(`https://github.com/${slug}/`))
    fail("Audit failed: tracking link must belong to the blocking parent.");
}

function checkLockedParents(entry, findings, rootManifest, graph) {
  const versions = new Set(findings.map((finding) => finding.version));
  for (const finding of findings) checkReportedPaths(entry, finding, graph);
  const affected = (edge) =>
    edge?.name === entry.package &&
    (versions.has(edge.version) ||
      semver.satisfies(edge.version, entry.vulnerableVersions, { includePrerelease: true }));

  // An audit report can omit an incoming edge when several parents share a
  // snapshot. Find all affected parents and their ancestors in the lockfile.
  const relevant = new Set();
  for (const [key, node] of graph) {
    if (affected(node.edges.get(entry.package))) relevant.add(key);
  }
  for (const key of relevant) {
    for (const parent of graph.get(key).parents) relevant.add(parent);
  }

  // Hoisting can resolve the same snapshot to different installation locations.
  // Visit each snapshot and manifest pair once, including in cyclic graphs.
  const visited = new Set();
  const pending = [{ key: ".", manifest: rootManifest }];
  while (pending.length > 0) {
    const { key, manifest, installed } = pending.pop();
    const id = `${key}>${manifest.href}`;
    if (visited.has(id)) continue;
    visited.add(id);
    for (const edge of graph.get(key).edges.values()) {
      const target = affected(edge);
      if (target) checkBlockingParent(entry, edge, installed);
      if (target || relevant.has(edge.key)) {
        const child = installedDependency(edge, manifest);
        if (relevant.has(edge.key)) pending.push(child);
      }
    }
  }
}

const commonKeys = [
  "cve",
  "expires",
  "ghsa",
  "issue",
  "justification",
  "package",
  "upstreamFix",
  "vulnerableVersions",
];
export function validateAudit(
  all,
  production,
  exceptions,
  now = new Date(),
  rootManifest = new URL("package.json", repository),
) {
  if (!Array.isArray(exceptions)) fail("Audit failed: malformed exception.");
  const ids = new Set();
  for (const entry of exceptions) {
    const compatible = object(entry) && Object.hasOwn(entry, "blockingParent");
    if (
      !hasKeys(
        entry,
        compatible
          ? [...commonKeys, "blockingParent", "userApprovedOn", "patchedVersions"]
          : commonKeys,
      ) ||
      !/^GHSA-[23456789cfghjmpqrvwx]{4}-[23456789cfghjmpqrvwx]{4}-[23456789cfghjmpqrvwx]{4}$/.test(
        entry.ghsa,
      ) ||
      !/^CVE-\d{4}-\d{4,}$/.test(entry.cve) ||
      typeof entry.upstreamFix !== "string" ||
      !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d*$/.test(
        entry.upstreamFix,
      ) ||
      !nonempty(entry.package) ||
      !nonempty(entry.vulnerableVersions) ||
      !nonempty(entry.justification) ||
      !Number.isSafeInteger(entry.issue) ||
      entry.issue <= 0 ||
      !isoDate(entry.expires) ||
      ids.has(entry.ghsa)
    )
      fail("Audit failed: malformed exception.");
    ids.add(entry.ghsa);
    // The date is inclusive in UTC; fail closed if the clock is invalid.
    if (!Number.isFinite(now.getTime()) || now.toISOString().slice(0, 10) > entry.expires)
      fail("Audit failed: expired exception.");
    if (compatible) validateCompatibility(entry, now.toISOString().slice(0, 10));
  }
  const allFindings = findings(all);
  const prodFindings = findings(production);
  let graph;
  for (const entry of exceptions) {
    if (prodFindings.some((finding) => finding.github_advisory_id === entry.ghsa))
      fail("Audit failed: exception found in production.");
    const matches = allFindings.filter((finding) => finding.github_advisory_id === entry.ghsa);
    if (matches.length === 0) fail("Audit failed: stale exception.");
    for (const finding of matches) {
      if (
        finding.module_name !== entry.package ||
        finding.vulnerable_versions !== entry.vulnerableVersions ||
        !Array.isArray(finding.cves) ||
        !finding.cves.includes(entry.cve) ||
        finding.patched_versions !== (entry.patchedVersions ?? "<0.0.0")
      )
        fail("Audit failed: exception does not match advisory.");
      if (entry.blockingParent) {
        graph ??= dependencyGraph(readLockfile(rootManifest));
        checkLockedParents(entry, finding.findings, rootManifest, graph);
      }
    }
  }
  if ([...allFindings, ...prodFindings].some((finding) => !ids.has(finding.github_advisory_id)))
    fail("Audit failed: unexcepted advisory.");
}

export function readAudit(args, execute = execFileSync, executable = process.env.npm_execpath) {
  if (!executable) fail("Audit failed: run with pnpm run audit.");
  const isScript = /\.[cm]?js$/.test(executable);
  let output;
  try {
    output = execute(
      isScript ? process.execPath : executable,
      [...(isScript ? [executable] : []), "audit", "--json", "--audit-level=low", ...args],
      {
        cwd: repository,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 16 * 1024 * 1024,
      },
    );
  } catch (error) {
    if (error.status !== 1 || typeof error.stdout !== "string")
      fail("Audit failed: audit command failed.");
    output = error.stdout;
    // Exit 1 is only expected for a valid report containing advisories.
    let report;
    try {
      report = JSON.parse(output);
    } catch {
      fail("Audit failed: invalid audit report.");
    }
    if (findings(report).length === 0) fail("Audit failed: audit command failed.");
  }
  try {
    return JSON.parse(output);
  } catch {
    fail("Audit failed: invalid audit report.");
  }
}

export function runAudit(
  read = readAudit,
  now = new Date(),
  exceptions = JSON.parse(
    readFileSync(new URL("./audit-exceptions.json", import.meta.url), "utf8"),
  ),
) {
  validateAudit(read([]), read(["--prod"]), exceptions, now);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    runAudit();
    console.info("Audit passed with validated, expiring development-only exceptions.");
  } catch (error) {
    console.error(
      error instanceof Error && error.message.startsWith("Audit failed:")
        ? error.message
        : "Audit failed: invalid audit configuration.",
    );
    process.exitCode = 1;
  }
}
