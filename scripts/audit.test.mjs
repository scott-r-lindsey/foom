import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { parse } from "yaml";
import { formatReport, reportIssue } from "./audit-dev-report.mjs";
import { readAudit, runAudit, validateAudit } from "./audit.mjs";

const load = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const all = load("../tests/fixtures/audit/development.json");
const prod = load("../tests/fixtures/audit/production.json");
const exceptions = [
  {
    ghsa: "GHSA-fc5q-39xc-vjpf",
    package: "picomatch",
    vulnerableVersions: "<=4.0.7",
    expires: "2026-12-01",
    issue: 1249,
    justification: "Historical development-only exception for the recorded audit report.",
    cve: "CVE-2026-112366",
    upstreamFix: "https://github.com/micromatch/picomatch/pull/194",
  },
];
const now = new Date("2026-11-17T00:00:00Z");
const finding = (report) => Object.values(report.advisories)[0];
const check = (report = all, production = prod, entries = exceptions, date = now) =>
  validateAudit(report, production, entries, date);

test("recorded development-only advisory passes and both audit scopes are requested", () => {
  check();
  check(all, prod, exceptions, new Date("2026-12-01T23:59:59.999Z"));
  check(prod, prod, []);
  const calls = [];
  runAudit(
    (args) => {
      calls.push(args);
      return prod;
    },
    now,
    [],
  );
  assert.deepEqual(calls, [[], ["--prod"]]);
});

test("expiry, invalid clock, stale exception and production exposure fail closed", () => {
  assert.throws(() => check(all, prod, exceptions, new Date("2026-12-02")), /expired exception/);
  assert.throws(() => check(all, prod, exceptions, new Date(NaN)), /expired exception/);
  assert.throws(() => check(prod), /stale exception/);
  assert.throws(() => check(all, all), /exception found in production/);
});

test("every advisory must be excepted in either scope, including additional findings", () => {
  assert.throws(() => check(all, prod, []), /unexcepted advisory/);
  const extra = structuredClone(all);
  const entry = structuredClone(finding(all));
  entry.github_advisory_id = "GHSA-xxxx-xxxx-xxxx";
  extra.advisories.other = entry;
  extra.metadata.vulnerabilities.high++;
  assert.throws(() => check(extra), /unexcepted advisory/);
  const otherProd = structuredClone(extra);
  delete otherProd.advisories[Object.keys(all.advisories)[0]];
  otherProd.metadata.vulnerabilities.high--;
  assert.throws(() => check(all, otherProd), /unexcepted advisory/);
});

test("every matching finding must retain the exact package/range and have no patch", () => {
  for (const [field, value] of [
    ["module_name", "other"],
    ["vulnerable_versions", "<=5.0.0"],
    ["patched_versions", ">=4.0.8"],
  ]) {
    const report = structuredClone(all);
    report.advisories.other = { ...structuredClone(finding(all)), [field]: value };
    report.metadata.vulnerabilities.high++;
    assert.throws(() => check(report), /does not match advisory/);
  }
});

function compatibleFixture(t, affectedVersion, declaredRange = "^4.0.0") {
  const root = mkdtempSync(join(tmpdir(), "audit-parent-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const parent = {
    name: "build-tool",
    version: "1.0.0",
    dependencies: { picomatch: declaredRange },
    repository: { url: "git+https://github.com/example/build-tool.git" },
  };
  const install = (manifest, directory = join(root, "node_modules", "build-tool")) => {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "package.json"), JSON.stringify(manifest));
  };
  install(parent);
  const entry = {
    ...exceptions[0],
    userApprovedOn: "2026-11-17",
    patchedVersions: ">=5.0.0",
    blockingParent: {
      package: parent.name,
      version: parent.version,
      range: parent.dependencies.picomatch,
      upstreamTracking: "https://github.com/example/build-tool/issues/1",
    },
  };
  const report = structuredClone(all);
  const advisory = finding(report);
  advisory.patched_versions = entry.patchedVersions;
  advisory.findings[0].paths = [".>build-tool>picomatch"];
  const affected = advisory.findings[0];
  affected.version = affectedVersion ?? affected.version;
  install(
    { name: "picomatch", version: affected.version },
    join(root, "node_modules", "picomatch"),
  );
  const parentSnapshot = `${parent.version}(peer@1.0.0)`;
  const lock = {
    lockfileVersion: "9.0",
    importers: {
      ".": {
        devDependencies: { "build-tool": { specifier: parent.version, version: parentSnapshot } },
      },
    },
    packages: { "build-tool@1.0.0": {}, [`picomatch@${affected.version}`]: {} },
    snapshots: {
      [`build-tool@${parentSnapshot}`]: { dependencies: { picomatch: affected.version } },
      [`picomatch@${affected.version}`]: {},
    },
  };
  const writeManifest = (pnpm, dependencies) =>
    install({ name: "audit-fixture", pnpm, dependencies }, root);
  writeManifest();
  const writeLock = () => writeFileSync(join(root, "pnpm-lock.yaml"), JSON.stringify(lock));
  writeLock();
  const verify = (production = prod, date = now) =>
    validateAudit(report, production, [entry], date, pathToFileURL(join(root, "package.json")));
  return { entry, report, parent, root, install, lock, writeLock, writeManifest, verify };
}

test("nightly reports dev-only advisories and rejects explicit and omitted production paths", (t) => {
  const { report, lock, root, writeLock } = compatibleFixture(t);
  const verify = (production = prod) =>
    validateAudit(report, production, [], now, pathToFileURL(join(root, "package.json")), true);
  assert.deepEqual(verify(), [
    {
      ghsa: "GHSA-fc5q-39xc-vjpf",
      package: "picomatch",
      range: "<=4.0.7",
      paths: [".>build-tool>picomatch"],
    },
  ]);
  assert.throws(() => verify(report), /production advisory/);

  const runtime = { specifier: "1.0.0", version: "1.0.0" };
  lock.importers["."].dependencies = { runtime };
  lock.packages["runtime@1.0.0"] = {};
  lock.snapshots["runtime@1.0.0"] = { optionalDependencies: { picomatch: "5.0.0" } };
  lock.packages["picomatch@5.0.0"] = {};
  lock.snapshots["picomatch@5.0.0"] = {};
  writeLock();
  assert.equal(verify().length, 1);

  // The registry's full report can omit a production path to a shared snapshot.
  lock.snapshots["runtime@1.0.0"].optionalDependencies.picomatch = "4.0.7";
  writeLock();
  assert.throws(() => verify(), /production advisory in pnpm lockfile/);
  finding(report).findings[0].paths.push(".>runtime>picomatch");
  assert.throws(() => verify(), /production advisory in pnpm lockfile/);

  for (const entries of [lock.packages, lock.snapshots]) {
    const runtimeEntry = entries["runtime@1.0.0"];
    delete entries["runtime@1.0.0"];
    writeLock();
    assert.throws(() => verify(), /missing production package or snapshot in pnpm lockfile/);
    entries["runtime@1.0.0"] = runtimeEntry;
  }
});

test("nightly blocks production bundles whose transitive contents may be absent from the lockfile", (t) => {
  const root = mkdtempSync(join(tmpdir(), "audit-bundle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const report = structuredClone(all);
  const advisory = finding(report);
  advisory.module_name = "dep-x";
  advisory.vulnerable_versions = "<2.0.0";
  advisory.findings = [{ version: "1.0.0", paths: [".>dep-x"] }];
  const direct = { specifier: "1.0.0", version: "1.0.0" };
  const lock = {
    lockfileVersion: "9.0",
    importers: {
      ".": { dependencies: { runtime: direct }, devDependencies: { "dep-x": direct } },
    },
    packages: { "runtime@1.0.0": {}, "dep-x@1.0.0": {} },
    snapshots: { "runtime@1.0.0": {}, "dep-x@1.0.0": {} },
  };
  const verify = (full = report) => {
    writeFileSync(join(root, "pnpm-lock.yaml"), JSON.stringify(lock));
    return validateAudit(full, prod, [], now, pathToFileURL(join(root, "package.json")), true);
  };
  assert.equal(verify().length, 1);

  // Runtime bundles example-lib, which can carry dep-x inside the tarball.
  // The audit reports only the separate dev installation of dep-x.
  lock.snapshots["runtime@1.0.0"].bundledDependencies = ["example-lib"];
  const bundleError = { message: "Audit failed: unverified production dependency bundle" };
  assert.throws(verify, bundleError);
  assert.throws(() => verify(prod), bundleError);
  lock.snapshots["runtime@1.0.0"].bundledDependencies = [];
  assert.equal(verify().length, 1);
  lock.snapshots["runtime@1.0.0"].bundledDependencies = false;
  assert.equal(verify().length, 1);

  lock.snapshots["runtime@1.0.0"].optionalDependencies = { nested: "1.0.0" };
  lock.snapshots["nested@1.0.0"] = {};
  const nested = { bundledDependencies: ["example-lib"] };
  lock.packages["nested@1.0.0"] = nested;
  assert.throws(verify, bundleError);
  for (const contents of [true, null, "example-lib", [null]]) {
    nested.bundledDependencies = contents;
    assert.throws(verify, bundleError);
  }
  delete nested.bundledDependencies;
  lock.importers["."].bundleDependencies = true;
  assert.throws(verify, bundleError);
  delete lock.importers["."].bundleDependencies;
  lock.packages["dep-x@1.0.0"].bundledDependencies = true;
  assert.equal(verify().length, 1);
});

test("nightly fails closed on invalid reports, paths, ranges, and exceptions", (t) => {
  const { report, entry, root } = compatibleFixture(t);
  const validate = (full = report, production = prod, entries = []) =>
    validateAudit(full, production, entries, now, pathToFileURL(join(root, "package.json")), true);
  assert.deepEqual(validate(prod), []);
  assert.equal(validate(report, prod, [entry]).length, 1);
  assert.throws(() => validate(prod, prod, [entry]), /stale exception/);
  assert.throws(
    () => validate(report, prod, [{ ...entry, expires: "2026-11-16" }]),
    /expired exception/,
  );
  assert.throws(() => validate(report, prod, [{ ...entry, expires: null }]), /malformed exception/);
  assert.throws(() => validate(report, { ...prod, advisories: null }), /invalid audit report/);
  assert.throws(() => validate({ ...report, muted: ["ignored"] }), /invalid audit report/);
  assert.throws(() => validate(report, report, [entry]), /exception found in production/);

  const advisory = finding(report);
  advisory.vulnerable_versions = "01.0.0";
  assert.throws(() => validate(), /invalid advisory range/);
  advisory.vulnerable_versions = "<=4.0.7";
  advisory.findings[0].version = "4.0.8";
  assert.throws(() => validate(), /inconsistent advisory version/);
  advisory.findings[0].version = "4.0.7";
  advisory.findings[0].paths = [".>unresolved>picomatch"];
  assert.throws(() => validate(), /advisory path disagrees with pnpm lockfile/);
  advisory.findings[0].paths = [".>unresolved>wrong-package"];
  assert.throws(() => validate(), /invalid development advisory report/);
});

test("only nightly publication events on main write the development report", (t) => {
  const root = mkdtempSync(join(tmpdir(), "audit-ci-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const summary = join(root, "summary");
  const output = join(root, "output");
  for (const event of ["pull_request", "push", "workflow_dispatch", "schedule"]) {
    for (const ref of ["refs/heads/main", "refs/heads/topic"]) {
      for (const publish of ["true", "false", undefined]) {
        const nightly =
          ref === "refs/heads/main" &&
          (event === "schedule" || (event === "workflow_dispatch" && publish === "true"));
        const env = {
          GITHUB_EVENT_NAME: event,
          GITHUB_REF: ref,
          FOOM_PUBLISH_NIGHTLY: publish,
          GITHUB_STEP_SUMMARY: summary,
          GITHUB_OUTPUT: output,
        };
        writeFileSync(output, "");
        writeFileSync(summary, "");
        runAudit(() => prod, now, [], env);
        if (nightly) {
          assert.equal(readFileSync(output, "utf8"), "dev_audit_report=[]\n");
          assert.match(readFileSync(summary, "utf8"), /audit is clear/);
        } else {
          assert.equal(readFileSync(output, "utf8"), "");
          assert.equal(readFileSync(summary, "utf8"), "");
          const read = (args) => (args.includes("--prod") ? prod : all);
          assert.throws(() => runAudit(read, now, [], env), /unexcepted advisory/);
        }
      }
    }
  }
});

test("nightly issue reporter validates fields and tracks findings and recovery in one issue", async () => {
  const calls = [];
  const title = "Nightly development dependency audit";
  const rows = [
    {
      ghsa: "GHSA-fc5q-39xc-vjpf",
      package: "picomatch",
      range: "<=4.0.7",
      paths: [".>@scope/build-tool>picomatch"],
      description: "secret upstream prose",
    },
  ];
  const context = { repo: { owner: "owner", repo: "repo" } };
  let issue;
  let labelError;
  const github = {
    paginate: async (list, options) => list(options),
    rest: {
      issues: {
        listForRepo: (options) => {
          assert.equal(options.labels, "audit-dev");
          assert.equal(options.state, "all");
          return [{ pull_request: {}, title }, ...(issue ? [issue] : [])];
        },
        createLabel: (options) => {
          calls.push(["label", options]);
          if (labelError) throw labelError;
        },
        create: (options) => {
          calls.push(["create", options]);
          issue = { ...options, number: 42, state: "open" };
        },
        update: (options) => {
          calls.push(["update", options]);
          issue = { ...issue, ...options };
        },
        createComment: (options) => calls.push(["comment", options]),
      },
    },
  };
  await reportIssue(github, context, []);
  for (const bad of [
    null,
    [null],
    [{ ...rows[0], ghsa: "GHSA-invalid" }],
    [{ ...rows[0], package: "@someone" }],
    [{ ...rows[0], range: "secret upstream prose" }],
    [{ ...rows[0], range: ">=1.0.0\n# injected" }],
    [{ ...rows[0], paths: [".>https://example.org>picomatch"] }],
    [{ ...rows[0], paths: [".>picomatch\n"] }],
    [{ ...rows[0], paths: [] }],
    [{ ...rows[0], paths: [0] }],
  ])
    await assert.rejects(reportIssue(github, context, bad), /Audit failed:/);
  assert.deepEqual(calls, []);
  labelError = { status: 403 };
  await assert.rejects(reportIssue(github, context, rows), (error) => error === labelError);
  labelError = { status: 422 };
  await reportIssue(github, context, rows);
  assert.deepEqual(issue.labels, ["audit-dev"]);
  assert.equal(
    issue.body,
    "Nightly development dependency advisories\n\n- GHSA-fc5q-39xc-vjpf `picomatch`\n  - `.>@scope/build-tool>picomatch`",
  );
  assert.match(formatReport(rows), /`picomatch` `<=4\.0\.7`/);
  await reportIssue(github, context, rows);
  const revised = [{ ...rows[0], range: "1.0.0 - 2.0.0 || >=4.0.7-beta.1 <4.0.9" }];
  await reportIssue(github, context, revised);
  issue.state = "closed";
  await reportIssue(github, context, revised);
  assert.equal(issue.state, "open");
  assert.doesNotMatch(issue.body, /4\.0\.[79]/);
  await reportIssue(github, context, []);
  await reportIssue(github, context, []);
  assert.deepEqual(
    calls.map(([method]) => method),
    ["label", "label", "create", "update", "comment", "update"],
  );
  assert.equal(calls[4][1].issue_number, 42);
  assert.match(calls[4][1].body, /audit is clear/);
});

test("CI passes only the nightly input to the blocking audit and isolates issue permissions", () => {
  const workflow = parse(
    readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
  );
  const { checks, quality, nightly, "audit-dev": reporter } = workflow.jobs;
  const audit = checks.steps.find((step) => step.id === "audit");
  assert.equal(audit.run, "pnpm run audit");
  assert.equal(audit.if, undefined);
  assert.equal(audit["continue-on-error"], undefined);
  assert.equal(audit.env.FOOM_PUBLISH_NIGHTLY, "${{ inputs.publish_nightly }}");
  assert.equal(checks.outputs.dev_audit_report, "${{ steps.audit.outputs.dev_audit_report }}");
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.equal(checks.permissions, undefined);
  assert.deepEqual(reporter.permissions, { contents: "read", issues: "write" });
  assert.equal(reporter.needs, "checks");
  assert.equal(reporter.concurrency.group, "audit-dev-issue");
  assert.match(reporter.if, /needs\.checks\.outputs\.dev_audit_report != ''/);
  assert.match(reporter.if, /github\.ref == 'refs\/heads\/main'/);
  assert.match(
    reporter.if,
    /github\.event_name == 'schedule' \|\| \(github\.event_name == 'workflow_dispatch' && inputs\.publish_nightly && !inputs\.check_macos_credentials\)/,
  );
  assert.deepEqual(
    Object.keys(workflow.jobs).filter((id) => workflow.jobs[id].permissions?.issues === "write"),
    ["audit-dev", "mcp-probe"],
  );
  assert.ok(quality.needs.includes("checks"));
  assert.ok(nightly.needs.includes("quality"));
  assert.ok(!quality.needs.includes("audit-dev"));
  assert.ok(!nightly.needs.includes("audit-dev"));
});

test("a compatible exception requires every reported path to have the recorded blocking parent", (t) => {
  const { entry, report, parent, install, root, lock, writeLock, verify } = compatibleFixture(t);
  verify();
  verify(prod, new Date("2026-12-01T23:59:59Z"));
  assert.throws(() => verify(report), /found in production/);
  assert.throws(() => verify(prod, new Date("2026-12-02")), /expired exception/);
  const paths = finding(report).findings[0].paths;
  paths.push(".>picomatch");
  assert.throws(() => verify(), /unexcepted dependency path/);
  paths.pop();
  paths.push(".>other-tool>build-tool>picomatch");
  assert.throws(() => verify(), /missing dependency in pnpm lockfile/);
  lock.importers["."].devDependencies["other-tool"] = { specifier: "1.0.0", version: "1.0.0" };
  lock.packages["other-tool@1.0.0"] = {};
  lock.snapshots["other-tool@1.0.0"] = { dependencies: { "build-tool": "2.0.0" } };
  lock.packages["build-tool@2.0.0"] = {};
  lock.snapshots["build-tool@2.0.0"] = {
    dependencies: { picomatch: finding(report).findings[0].version },
  };
  writeLock();
  assert.throws(() => verify(), /missing installed dependency/);
  const other = join(root, "node_modules", "other-tool");
  install({ name: "other-tool", version: "1.0.0" }, other);
  assert.throws(() => verify(), /installed dependency disagrees with pnpm lockfile/);
  install({ ...parent, version: "2.0.0" }, join(other, "node_modules", "build-tool"));
  assert.throws(() => verify(), /stale blocking parent/);
  paths.pop();
  // A changed declaration stales the record even when the fix is still excluded.
  install({ ...parent, dependencies: { picomatch: "^4.0.1" } });
  assert.throws(() => verify(), /stale blocking parent/);
  // Both declarations agree, but a non-minimum patched version now fits.
  entry.blockingParent.range = "^4 || 6.x";
  install({ ...parent, dependencies: { picomatch: entry.blockingParent.range } });
  assert.throws(() => verify(), /compatible patched release/);
});

test("stale installations cannot validate a changed or missing lockfile resolution", (t) => {
  const { report, root, lock, writeLock, verify } = compatibleFixture(t);
  const ref = lock.importers["."].devDependencies["build-tool"];
  const snapshot = lock.snapshots[`build-tool@${ref.version}`];
  ref.version = "2.0.0";
  lock.packages["build-tool@2.0.0"] = {};
  lock.snapshots["build-tool@2.0.0"] = snapshot;
  writeLock();
  assert.throws(() => verify(), /installed dependency disagrees with pnpm lockfile/);
  ref.version = "1.0.0";
  writeLock();
  assert.throws(() => verify(), /missing dependency in pnpm lockfile/);
  ref.version = "1.0.0(peer@1.0.0)";
  writeLock();
  finding(report).findings[0].version = "4.0.6";
  assert.throws(() => verify(), /advisory finding disagrees with pnpm lockfile/);
  rmSync(join(root, "pnpm-lock.yaml"));
  assert.throws(() => verify(), /invalid pnpm lockfile/);
});

test("unrelated aliases and resolutions do not invalidate a blocking parent", (t) => {
  const { lock, writeLock, verify } = compatibleFixture(t);
  lock.importers["."].devDependencies.x = {
    specifier: "npm:semver@7.8.5",
    version: "semver@7.8.5",
  };
  lock.packages["semver@7.8.5"] = {};
  lock.snapshots["semver@7.8.5"] = {};
  writeLock();
  verify();
  lock.snapshots["semver@7.8.5"].dependencies = { unrelated: "link:../unrelated" };
  writeLock();
  verify();
});

test("an aliased ancestor uses the package name in the report and the alias on disk", (t) => {
  const { report, parent, root, install, lock, writeLock, verify } = compatibleFixture(t);
  const dependencies = lock.importers["."].devDependencies;
  const parentRef = dependencies[parent.name];
  delete dependencies[parent.name];
  dependencies.x = { specifier: "npm:@example/wrapper@1.0.0", version: "@example/wrapper@1.0.0" };
  lock.packages["@example/wrapper@1.0.0"] = {};
  lock.snapshots["@example/wrapper@1.0.0"] = { dependencies: { [parent.name]: parentRef.version } };
  install({ name: "@example/wrapper", version: "1.0.0" }, join(root, "node_modules", "x"));
  finding(report).findings[0].paths = [".>@example/wrapper>build-tool>picomatch"];
  writeLock();
  verify();
  delete lock.packages["@example/wrapper@1.0.0"];
  writeLock();
  assert.throws(() => verify(), /missing dependency in pnpm lockfile/);
  dependencies[parent.name] = parentRef;
  finding(report).findings[0].paths = [".>build-tool>picomatch"];
  writeLock();
  assert.throws(() => verify(), /missing dependency in pnpm lockfile/);
});

test("a deduplicated finding must cover every reachable locked parent", (t) => {
  const { report, root, install, lock, writeLock, verify } = compatibleFixture(t);
  const affected = finding(report).findings[0];
  lock.packages["other-tool@1.0.0"] = {};
  lock.snapshots["other-tool@1.0.0"] = { dependencies: { picomatch: affected.version } };
  install(
    { name: "other-tool", version: "1.0.0", dependencies: { picomatch: ">=4.0.0" } },
    join(root, "node_modules", "other-tool"),
  );
  writeLock();
  verify(); // An unreachable snapshot is not part of the audited graph.
  lock.importers["."].devDependencies["other-tool"] = { specifier: "1.0.0", version: "1.0.0" };
  writeLock();
  assert.throws(() => verify(), /unexcepted dependency path/);
  affected.paths.push(".>other-tool>picomatch");
  assert.throws(() => verify(), /unexcepted dependency path/);
  affected.paths.pop();
  lock.packages["picomatch@4.0.6"] = {};
  lock.snapshots["picomatch@4.0.6"] = {};
  lock.snapshots["other-tool@1.0.0"].dependencies.picomatch = "4.0.6";
  writeLock();
  assert.throws(() => verify(), /unexcepted dependency path/);
});

test("the effective optional declaration controls a locked optional edge", (t) => {
  const { report, parent, install, lock, writeLock, verify } = compatibleFixture(t);
  const ref = lock.importers["."].devDependencies["build-tool"].version;
  const affected = finding(report).findings[0];
  lock.snapshots[`build-tool@${ref}`] = { optionalDependencies: { picomatch: affected.version } };
  writeLock();
  install({ ...parent, optionalDependencies: { picomatch: ">=4.0.0" } });
  assert.throws(() => verify(), /compatible patched release/);
  const { dependencies, ...identity } = parent;
  install({ ...identity, optionalDependencies: dependencies });
  verify();
  install({
    ...parent,
    dependencies: { picomatch: ">=4.0.0" },
    optionalDependencies: dependencies,
  });
  assert.throws(() => verify(), /compatible patched release/);
  install(parent);
  assert.throws(() => verify(), /stale blocking parent/);
});

test("a compatible fix in either peer declaration invalidates the exception", (t) => {
  const { parent, install, lock, writeLock, verify } = compatibleFixture(t);
  const lockedParent = lock.packages["build-tool@1.0.0"];
  lockedParent.peerDependencies = { picomatch: "^4.0.0" };
  writeLock();
  install({ ...parent, peerDependencies: { picomatch: "^4.0.0" } });
  verify();
  install({ ...parent, peerDependencies: { picomatch: ">=4.0.0" } });
  assert.throws(() => verify(), /compatible patched release/);
  install(parent);
  lockedParent.peerDependencies.picomatch = ">=4.0.0";
  writeLock();
  assert.throws(() => verify(), /compatible patched release/);
});

test("lockfile and manifest overrides must stay within the declared range", (t) => {
  const { lock, writeLock, writeManifest, verify } = compatibleFixture(t);
  for (const writeOverrides of [
    (overrides) => {
      lock.overrides = overrides;
      writeLock();
    },
    (overrides) => writeManifest({ overrides }),
  ]) {
    writeOverrides({ "build-tool>picomatch": "4.0.7" });
    verify();
    writeOverrides({ "build-tool@>=2>picomatch": ">=4.0.0" });
    verify();
    for (const selector of ["picomatch@^4", "build-tool@>=1>picomatch@^4"]) {
      writeOverrides({ [selector]: ">=4.0.0" });
      assert.throws(() => verify(), /pnpm resolution/);
    }
    for (const specifier of ["^3 || ^4", "latest"]) {
      writeOverrides({ "build-tool>picomatch": specifier });
      assert.throws(() => verify(), /pnpm resolution/);
    }
    writeOverrides({});
  }
  const overrides = { "build-tool>picomatch": "$other" };
  writeManifest({ overrides }, { other: "4.0.7" });
  verify();
  writeManifest({ overrides }, { other: ">=4.0.0" });
  assert.throws(() => verify(), /pnpm resolution/);
});

test("package extensions must stay within the declared range", (t) => {
  const { writeManifest, verify } = compatibleFixture(t);
  const extend = (field, specifier) =>
    writeManifest({ packageExtensions: { "build-tool@1": { [field]: { picomatch: specifier } } } });
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    extend(field, "~4.0.0");
    verify();
    extend(field, ">=4.0.0");
    assert.throws(() => verify(), /pnpm resolution/);
  }
});

test("patches to the blocking parent or affected dependency invalidate the exception", (t) => {
  const { report, lock, writeLock, writeManifest, verify } = compatibleFixture(t);
  const { version } = finding(report).findings[0];
  for (const writePatches of [
    (selector) => writeManifest({ patchedDependencies: { [selector]: "dependency.patch" } }),
    (selector) => {
      lock.patchedDependencies = { [selector]: { hash: "hash", path: "dependency.patch" } };
      writeLock();
    },
  ]) {
    // The installed fixture manifest already reports a range that excludes the fix.
    for (const selector of [
      "build-tool@1.0.0",
      "build-tool@^1",
      "picomatch",
      `picomatch@${version}`,
    ]) {
      writePatches(selector);
      assert.throws(() => verify(), /patched dependency/);
    }
    for (const selector of ["other-tool", "build-tool@2.0.0", "picomatch@^5"]) {
      writePatches(selector);
      verify();
    }
  }
});

test("a pnpmfile invalidates compatibility evidence without running its hooks", (t) => {
  const { root, lock, writeLock, verify } = compatibleFixture(t);
  lock.pnpmfileChecksum = "hook-checksum";
  writeLock();
  assert.throws(() => verify(), /pnpmfile/);
  delete lock.pnpmfileChecksum;
  writeLock();
  writeFileSync(join(root, ".pnpmfile.cjs"), "throw new Error('unexpected hook execution');");
  assert.throws(() => verify(), /pnpmfile/);
});

test("workspace resolution settings also constrain compatibility exceptions", (t) => {
  const { root, verify } = compatibleFixture(t);
  const workspace = join(root, "pnpm-workspace.yaml");
  writeFileSync(workspace, "overrides:\n  picomatch: ^4.0.0\n");
  verify();
  writeFileSync(workspace, "overrides:\n  picomatch: '>=4.0.0'\n");
  assert.throws(() => verify(), /pnpm resolution/);
});

test("compatible exceptions bind approval, reported fix and tracking to the installed parent", (t) => {
  const { entry, verify } = compatibleFixture(t);
  for (const [key, value, error] of [
    ["userApprovedOn", "2026-11-16", /malformed/],
    ["userApprovedOn", "2026-11-18", /malformed/],
    ["userApprovedOn", "invalid", /malformed/],
    ["patchedVersions", "<0.0.0", /malformed/],
    ["patchedVersions", "invalid", /malformed/],
    ["patchedVersions", ">=5.0.1", /does not match/],
    ["cve", "CVE-2026-9999", /does not match/],
    ["blockingParent", null, /malformed/],
  ]) {
    const original = entry[key];
    entry[key] = value;
    assert.throws(() => verify(), error);
    entry[key] = original;
  }
  for (const key of Object.keys(entry.blockingParent)) {
    const original = entry.blockingParent[key];
    delete entry.blockingParent[key];
    assert.throws(() => verify(), /malformed/);
    entry.blockingParent[key] = original;
  }
  entry.blockingParent.upstreamTracking = entry.upstreamFix;
  assert.throws(() => verify(), /tracking link/);
  entry.blockingParent.upstreamTracking = "https://github.com/example/build-tool";
  assert.throws(() => verify(), /malformed/);
});

test("an exact prerelease common to both ranges invalidates the exception", (t) => {
  const { entry, report, parent, install, verify } = compatibleFixture(t);
  const advisory = finding(report);
  const exact = "5.0.0-rc.2";
  const prereleases = ">=5.0.0-rc.1 <5.0.0";
  for (const [patchedVersions, parentRange] of [
    [exact, prereleases],
    [`${exact} || >=6.0.0`, prereleases],
    [prereleases, exact],
  ]) {
    entry.patchedVersions = advisory.patched_versions = patchedVersions;
    verify();
    entry.blockingParent.range = `^4.0.0 || ${parentRange}`;
    install({ ...parent, dependencies: { picomatch: entry.blockingParent.range } });
    assert.throws(() => verify(), /compatible patched release/);
    entry.blockingParent.range = parent.dependencies.picomatch;
    install(parent);
  }
});

test("a prerelease interval can overlap a patched range below 0.0.0", (t) => {
  const { entry, report, verify } = compatibleFixture(t, "0.0.0-rc.1", ">=0.0.0-rc.1 <0.0.0");
  entry.patchedVersions = finding(report).patched_versions = ">=0.0.0-rc.2";
  assert.throws(() => verify(), /compatible patched release/);
});

test("prerelease ranges require a version that satisfies both complete ranges", (t) => {
  const { entry, report, parent, install, verify } = compatibleFixture(t);
  const advisory = finding(report);
  for (const [parentRange, patchedVersions, overlap] of [
    ["^4.0.0", "4.1.0-rc.1", false],
    [">=5.0.1-rc.1 <5.0.1", ">=5.0.0-rc.1 >5.0.0 <5.0.1", false],
    [">5.0.0 <5.0.1-rc.2", ">=5.0.1-rc.1 <5.0.1", true],
    [">=0.0.0-rc.1 <0.0.0", ">=0.0.0-rc.2 <0.0.0 || >=5.0.0", true],
    [">5.0.0-rc.1 <5.0.0-rc.1.0", ">=5.0.0-rc.1", false],
    [">5.0.0 <5.0.1-0", ">=5.0.0", false],
    [">5.0.0 <5.0.1", ">=5.0.0", false],
    [">5.0.0 <=5.0.1", ">=5.0.0", true],
    [">=5.0.0-rc.1 <5.0.0-rc.2", ">=5.0.0-rc.2", false],
  ]) {
    entry.patchedVersions = advisory.patched_versions = patchedVersions;
    entry.blockingParent.range = `^4.0.0 || ${parentRange}`;
    install({ ...parent, dependencies: { picomatch: entry.blockingParent.range } });
    if (overlap) assert.throws(() => verify(), /compatible patched release/);
    else verify();
  }
});

test("malformed, duplicate and unknown-field exceptions are rejected", () => {
  for (const entries of [null, {}, [null], [exceptions[0], exceptions[0]]])
    assert.throws(() => check(all, prod, entries), /malformed exception/);
  for (const [field, value] of [
    ["ghsa", "*"],
    ["cve", "invalid"],
    ["upstreamFix", "https://example.com"],
    ["package", ""],
    ["vulnerableVersions", null],
    ["expires", "2026-02-30"],
    ["expires", "tomorrow"],
    ["expires", 1],
    ["issue", 0],
    ["issue", "1249"],
    ["justification", " "],
    ["unknown", true],
  ]) {
    assert.throws(
      () => check(all, prod, [{ ...exceptions[0], [field]: value }]),
      /malformed exception/,
    );
  }
  for (const field of Object.keys(exceptions[0])) {
    const entry = { ...exceptions[0] };
    delete entry[field];
    assert.throws(() => check(all, prod, [entry]), /malformed exception/);
  }
});

test("malformed audit reports never hide advisories or registry errors", () => {
  for (const report of [
    null,
    {},
    { ...prod, error: "registry" },
    { ...prod, muted: ["hidden"] },
    { ...prod, metadata: {} },
    { ...all, advisories: {} },
  ])
    assert.throws(() => check(report), /invalid audit report/);
  for (const [field, value] of [
    ["github_advisory_id", "invalid"],
    ["module_name", ""],
    ["vulnerable_versions", null],
    ["findings", []],
    ["findings", [{ version: "4.0.7", paths: [] }]],
    ["findings", [{ version: "", paths: ["path"] }]],
  ]) {
    const report = structuredClone(all);
    finding(report)[field] = value;
    assert.throws(() => check(report), /invalid audit report/);
  }
  for (const source of [all, prod]) {
    const renamed = structuredClone(source);
    const { high, ...rest } = renamed.metadata.vulnerabilities;
    renamed.metadata.vulnerabilities = { ...rest, unrecognized: high };
    const extra = structuredClone(source);
    extra.metadata.vulnerabilities.unrecognized = 0;
    for (const report of [renamed, extra])
      assert.throws(
        () => (source === all ? check(report) : check(all, report)),
        /invalid audit report/,
      );
  }
});

test("audit command uses argument arrays, low threshold, JSON and explicit production scope", () => {
  const execute = (file, args, options) => {
    assert.equal(file, process.execPath);
    assert.deepEqual(args, ["/fixture/pnpm.cjs", "audit", "--json", "--audit-level=low", "--prod"]);
    assert.deepEqual(options.stdio, ["ignore", "pipe", "pipe"]);
    return JSON.stringify(prod);
  };
  assert.deepEqual(readAudit(["--prod"], execute, "/fixture/pnpm.cjs"), prod);
});

test("command failures, invalid JSON and empty failure reports fail with fixed messages", () => {
  const run = (execute) => readAudit([], execute, "/fixture/pnpm.cjs");
  assert.deepEqual(
    run(() => {
      throw { status: 1, stdout: JSON.stringify(all) };
    }),
    all,
  );
  for (const error of [
    { status: 2, stdout: JSON.stringify(all) },
    { status: 1, stdout: JSON.stringify(prod) },
    new Error("SECRET"),
  ])
    assert.throws(
      () =>
        run(() => {
          throw error;
        }),
      { message: "Audit failed: audit command failed." },
    );
  assert.throws(() => run(() => "broken SECRET"), {
    message: "Audit failed: invalid audit report.",
  });
  assert.throws(
    () =>
      run(() => {
        throw { status: 1, stdout: "SECRET" };
      }),
    { message: "Audit failed: invalid audit report." },
  );
  assert.throws(() => readAudit([], () => "", ""), /run with pnpm run audit/);
});

test("standalone pnpm executables run directly rather than through Node", () => {
  const execute = (file, args) => {
    assert.equal(file, "/fixture/pnpm");
    assert.deepEqual(args, ["audit", "--json", "--audit-level=low"]);
    return JSON.stringify(prod);
  };
  assert.deepEqual(readAudit([], execute, "/fixture/pnpm"), prod);
});
