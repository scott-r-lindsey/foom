import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { pathToFileURL } from "node:url";

import semver from "semver";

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
  const parentRange = new semver.Range(declared);
  const patchedRange = new semver.Range(patched);
  // Exact prereleases must be tested against the whole range. intersects()
  // compares individual comparators, which can lose prerelease eligibility.
  for (const [source, other] of [
    [parentRange, patchedRange],
    [patchedRange, parentRange],
  ]) {
    for (const comparator of source.set.flat()) {
      if (
        comparator.value &&
        comparator.operator === "" &&
        source.test(comparator.semver) &&
        other.test(comparator.semver)
      )
        return true;
    }
  }
  return parentRange.intersects(patchedRange);
}

function checkBlockingParent(entry, finding, rootManifest) {
  const parent = entry.blockingParent;
  for (const path of finding.paths) {
    const [root, ...packages] = path.split(">");
    if (
      root !== "." ||
      packages.at(-1) !== entry.package ||
      packages.at(-2) !== parent.package ||
      !packages.every(packageName)
    )
      fail("Audit failed: unexcepted dependency path.");
    // Follow the actual hoisted or nested installation for each reported path.
    let manifest = rootManifest;
    try {
      for (const name of packages.slice(0, -1)) {
        manifest = pathToFileURL(findPackageJSON(name, manifest));
      }
    } catch {
      fail("Audit failed: missing blocking parent.");
    }
    const installed = JSON.parse(readFileSync(manifest, "utf8"));
    const declared = installed.dependencies?.[entry.package];
    if (
      installed.name !== parent.package ||
      installed.version !== parent.version ||
      declared !== parent.range ||
      !semver.satisfies(finding.version, declared) ||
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
  rootManifest = new URL("../package.json", import.meta.url),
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
      if (entry.blockingParent)
        for (const affected of finding.findings) checkBlockingParent(entry, affected, rootManifest);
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
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 },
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
