import { execFileSync } from "node:child_process";
import { appendFileSync, lstatSync, readFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { pathToFileURL } from "node:url";

import semver from "semver";
import { parse } from "yaml";
import { advisoryId, formatReport, packageName, reportRows } from "./audit-dev-report.mjs";
import { nightlyRequested } from "./nightly.mjs";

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
      !advisoryId(entry.github_advisory_id) ||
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
  const parent = new semver.Range(declared);
  const fix = new semver.Range(patched);
  const core = ({ major, minor, patch }) => `${major}.${minor}.${patch}`;
  const candidates = new Set(["0.0.0"]);
  // If two comparator sets overlap, their lowest common stable version
  // comes from a lower bound or exact comparator. A common prerelease
  // starts at the first prerelease on a named tuple or at a lower bound.
  for (const { operator, semver: version, value } of [...parent.set, ...fix.set].flat()) {
    if (version.prerelease?.length) candidates.add(`${core(version)}-0`);
    if (!value || operator.startsWith("<")) continue;
    if (operator === ">" && version.prerelease.length === 0) {
      candidates.add(semver.inc(version, "patch"));
      continue;
    }
    candidates.add(core(version));
    candidates.add(operator === ">" ? `${version.version}.0` : version.version);
  }
  const matches = (version) => parent.test(version) && fix.test(version);
  return [...candidates].some(matches);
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

const declarationFields = ["dependencies", "optionalDependencies", "peerDependencies"];
const declarations = (manifest, name) =>
  declarationFields
    .map((field) => manifest?.[field])
    .filter((dependencies) => Object.hasOwn(dependencies ?? {}, name))
    .map((dependencies) => dependencies[name]);

function readResolutionSettings(rootManifest, lock) {
  const pnpmfile = new URL(".pnpmfile.cjs", rootManifest);
  if (lstatSync(pnpmfile, { throwIfNoEntry: false }) || lock.pnpmfileChecksum)
    fail("Audit failed: pnpmfile prevents validating a blocking parent.");
  const workspaceFile = new URL("pnpm-workspace.yaml", rootManifest);
  const workspace = lstatSync(workspaceFile, { throwIfNoEntry: false })
    ? parse(readFileSync(workspaceFile, "utf8"))
    : undefined;
  const manifest = JSON.parse(readFileSync(rootManifest, "utf8"));
  const overrides = { ...manifest.resolutions, ...manifest.pnpm?.overrides };
  const direct = {
    ...manifest.devDependencies,
    ...manifest.dependencies,
    ...manifest.optionalDependencies,
  };
  const configs = [lock, { ...manifest.pnpm, overrides }, workspace];
  const patches = configs.flatMap((config) =>
    Object.keys(config?.patchedDependencies ?? {}).map(packageSelector),
  );
  return { configs, direct, patches };
}

function packageSelector(selector) {
  const at = selector.indexOf("@", 1);
  return at < 0 ? [selector] : [selector.slice(0, at), selector.slice(at + 1)];
}

function checkPatchedDependency(patches, name, version) {
  if (
    patches.some(
      ([target, specifier]) =>
        target === name &&
        (!specifier || specifier.trim() === "*" || semver.satisfies(version, specifier)),
    )
  )
    fail("Audit failed: patched dependency prevents validating a blocking parent.");
}

function checkResolutionSettings(entry, { configs, direct }) {
  const parent = entry.blockingParent;
  const matchesParent = (selector) => {
    const [name, specifier] = packageSelector(selector);
    return name === parent.package && (!specifier || semver.satisfies(parent.version, specifier));
  };
  const checkRange = (specifier) => {
    if (!range(specifier) || !semver.subset(specifier, parent.range))
      fail("Audit failed: pnpm resolution exceeds the blocking parent's declared range.");
  };
  for (const config of configs) {
    for (const [selector, specifier] of Object.entries(config?.overrides ?? {})) {
      // Match pnpm's delimiter, which skips the > in a selector like tar@>=7.
      const separator = selector.search(/[^ |@]>/) + 1;
      const target = separator ? selector.slice(separator + 1) : selector;
      if (
        packageSelector(target)[0] === entry.package &&
        (!separator || matchesParent(selector.slice(0, separator)))
      ) {
        const reference = typeof specifier === "string" && specifier.startsWith("$");
        checkRange(reference ? direct[specifier.slice(1)] : specifier);
      }
    }
    for (const [selector, extension] of Object.entries(config?.packageExtensions ?? {})) {
      if (matchesParent(selector))
        for (const specifier of declarations(extension, entry.package)) checkRange(specifier);
    }
  }
}

function dependencyGraph(lock, includeDev = true) {
  const graph = new Map([[".", { parents: new Set() }]]);
  for (const [key, node] of graph) {
    const root = key === ".";
    const snapshot = root ? lock.importers["."] : lock.snapshots[key];
    if (
      !includeDev &&
      (!object(snapshot) ||
        ["dependencies", "optionalDependencies"].some(
          (field) => Object.hasOwn(snapshot, field) && !object(snapshot[field]),
        ))
    )
      fail("Audit failed: incomplete production dependency graph.");
    const dependencies = {
      ...(root && includeDev ? snapshot.devDependencies : undefined),
      ...snapshot?.dependencies,
      ...snapshot?.optionalDependencies,
    };
    node.edges = [];
    for (const [alias, ref] of Object.entries(dependencies)) {
      const resolved = root ? ref?.version : ref;
      const base = typeof resolved === "string" ? resolved.split("(", 1)[0] : "";
      const at = base.indexOf("@", 1);
      const protocol = base.indexOf(":");
      const separator = protocol < 0 || at < protocol ? at : -1;
      const name = separator < 0 ? alias : base.slice(0, separator);
      const version = base.slice(separator + 1);
      const child =
        typeof resolved !== "string"
          ? undefined
          : separator < 0
            ? `${alias}@${resolved}`
            : resolved;
      const valid =
        packageName(alias) &&
        packageName(name) &&
        semver.valid(version) !== null &&
        object(lock.packages[`${name}@${version}`]) &&
        object(lock.snapshots[child]);
      const optional = Object.hasOwn(snapshot.optionalDependencies ?? {}, alias);
      // Retain incomplete resolutions so reported paths and affected
      // descendants still require complete lockfile evidence.
      node.edges.push({ alias, name, version, key: child, optional, valid });
      if (!child) continue;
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
    let keys = new Set([root]);
    let edges;
    for (const name of packages) {
      edges = [...keys].flatMap((key) =>
        graph.get(key).edges.filter((edge) => edge.name === name && edge.valid),
      );
      if (edges.length === 0) fail("Audit failed: missing dependency in pnpm lockfile.");
      keys = new Set(edges.map((edge) => edge.key));
    }
    if (!edges.some((edge) => edge.version === finding.version))
      fail("Audit failed: advisory finding disagrees with pnpm lockfile.");
  }
}

function installedDependency(edge, parentManifest) {
  let manifest;
  let installed;
  try {
    manifest = pathToFileURL(findPackageJSON(edge.alias, parentManifest));
    installed = JSON.parse(readFileSync(manifest, "utf8"));
  } catch {
    fail("Audit failed: missing installed dependency.");
  }
  if (installed?.name !== edge.name || installed.version !== edge.version)
    fail("Audit failed: installed dependency disagrees with pnpm lockfile.");
  return { key: edge.key, manifest, installed };
}

function checkBlockingParent(entry, edge, installed, lock) {
  const parent = entry.blockingParent;
  if (installed?.name !== parent.package) fail("Audit failed: unexcepted dependency path.");
  // The snapshot stores resolved versions. Match the recorded declaration
  // against the manifest, and check every range, including lockfile peer metadata.
  const optional = Object.hasOwn(installed.optionalDependencies ?? {}, edge.alias);
  const declared = optional
    ? installed.optionalDependencies[edge.alias]
    : (installed.dependencies?.[edge.alias] ?? installed.peerDependencies?.[edge.alias]);
  const lockedParent = lock.packages[`${installed.name}@${installed.version}`];
  if (
    installed.version !== parent.version ||
    edge.alias !== entry.package ||
    optional !== edge.optional ||
    declared !== parent.range ||
    !semver.satisfies(edge.version, declared) ||
    [...declarations(installed, edge.alias), ...declarations(lockedParent, edge.alias)].some(
      (specifier) => !range(specifier) || rangesOverlap(specifier, entry.patchedVersions),
    )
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

function checkLockedParents(entry, findings, rootManifest, graph, lock, patches) {
  checkPatchedDependency(patches, entry.blockingParent.package, entry.blockingParent.version);
  const versions = new Set(findings.map((finding) => finding.version));
  for (const finding of findings) checkReportedPaths(entry, finding, graph);
  const affected = (edge) =>
    edge.name === entry.package &&
    (!semver.valid(edge.version) ||
      versions.has(edge.version) ||
      semver.satisfies(edge.version, entry.vulnerableVersions, { includePrerelease: true }));

  // An audit report can omit an incoming edge when several parents share a
  // snapshot. Find all affected parents and their ancestors in the lockfile.
  const relevant = new Set();
  for (const [key, node] of graph) {
    if (node.edges.some(affected)) relevant.add(key);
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
    for (const edge of graph.get(key).edges) {
      const target = affected(edge);
      if (target || relevant.has(edge.key)) {
        if (!edge.valid) fail("Audit failed: missing dependency in pnpm lockfile.");
        if (target) {
          checkPatchedDependency(patches, edge.name, edge.version);
          checkBlockingParent(entry, edge, installed, lock);
        }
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
  nightly = false,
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
  let lock;
  let settings;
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
        lock ??= readLockfile(rootManifest);
        settings ??= readResolutionSettings(rootManifest, lock);
        graph ??= dependencyGraph(lock);
        checkResolutionSettings(entry, settings);
        checkLockedParents(entry, finding.findings, rootManifest, graph, lock, settings.patches);
      }
    }
  }
  if (nightly) return classifyDevelopment(allFindings, prodFindings, lock, graph, rootManifest);
  if ([...allFindings, ...prodFindings].some((finding) => !ids.has(finding.github_advisory_id)))
    fail("Audit failed: unexcepted advisory.");
}

function productionBundleNames(lock, edges) {
  const names = new Set();
  // Bundled copies can ship inside the parent tarball without their own
  // snapshot. Their versions cannot be inferred from other resolved copies.
  const metadata = [
    lock.importers["."],
    ...edges.flatMap(({ name, version, key }) => [
      lock.packages[`${name}@${version}`],
      lock.snapshots[key],
    ]),
  ];
  for (const entry of metadata) {
    for (const field of ["bundledDependencies", "bundleDependencies"]) {
      if (!Object.hasOwn(entry, field) || entry[field] === false) continue;
      const bundled = entry[field];
      if (!Array.isArray(bundled) || !bundled.every(packageName))
        fail("Audit failed: unverified production dependency bundle.");
      for (const name of bundled) names.add(name);
    }
  }
  return names;
}

function classifyDevelopment(all, production, lock, graph, rootManifest) {
  if (production.length > 0) fail("Audit failed: production advisory.");
  if (all.length === 0) return [];
  lock ??= readLockfile(rootManifest);
  graph ??= dependencyGraph(lock);
  const productionEdges = [...dependencyGraph(lock, false).values()].flatMap((node) => node.edges);
  if (productionEdges.some((edge) => !edge.valid))
    fail("Audit failed: incomplete production dependency graph.");
  const bundledNames = productionBundleNames(lock, productionEdges);

  const rows = reportRows(
    all.map((entry) => ({
      ghsa: entry.github_advisory_id,
      package: entry.module_name,
      range: entry.vulnerable_versions,
      paths: [...new Set(entry.findings.flatMap((finding) => finding.paths))].sort(),
    })),
  );
  for (const entry of all) {
    const name = entry.module_name;
    const vulnerable = entry.vulnerable_versions;
    const affected = (version) =>
      semver.satisfies(version, vulnerable, { includePrerelease: true });
    if (!range(vulnerable)) fail("Audit failed: invalid advisory range.");
    if (bundledNames.has(name)) fail("Audit failed: production advisory in bundled dependency.");
    if (productionEdges.some((edge) => edge.name === name && affected(edge.version)))
      fail("Audit failed: production advisory in pnpm lockfile.");

    for (const { version, paths } of entry.findings) {
      if (!semver.valid(version) || !affected(version))
        fail("Audit failed: inconsistent advisory version.");
      for (const path of paths) {
        let keys = new Set(["."]);
        const names = path.split(">").slice(1);
        for (const [index, part] of names.entries()) {
          const last = index === names.length - 1;
          keys = new Set(
            [...keys].flatMap((key) =>
              graph
                .get(key)
                .edges.filter(
                  (edge) => edge.valid && edge.name === part && (!last || edge.version === version),
                )
                .map((edge) => edge.key),
            ),
          );
          if (keys.size === 0) fail("Audit failed: advisory path disagrees with pnpm lockfile.");
        }
      }
    }
  }
  return rows;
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
  env = {},
) {
  const nightly = nightlyRequested(
    env.GITHUB_EVENT_NAME,
    env.GITHUB_REF,
    env.FOOM_PUBLISH_NIGHTLY === "true",
  );
  const rows = validateAudit(read([]), read(["--prod"]), exceptions, now, undefined, nightly);
  if (nightly) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, `${formatReport(rows)}\n`);
    appendFileSync(env.GITHUB_OUTPUT, `dev_audit_report=${JSON.stringify(rows)}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    runAudit(undefined, undefined, undefined, process.env);
    console.info("Dependency audit passed.");
  } catch (error) {
    console.error(
      error instanceof Error && error.message.startsWith("Audit failed:")
        ? error.message
        : "Audit failed: invalid audit configuration.",
    );
    process.exitCode = 1;
  }
}
