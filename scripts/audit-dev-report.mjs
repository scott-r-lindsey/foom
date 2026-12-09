const label = "audit-dev";
const title = "Nightly development dependency audit";
const recovered = "The nightly development dependency audit is clear.";

export const advisoryId = (value) =>
  typeof value === "string" &&
  /^GHSA-[23456789cfghjmpqrvwx]{4}-[23456789cfghjmpqrvwx]{4}-[23456789cfghjmpqrvwx]{4}$/.test(
    value,
  );

export const packageName = (value) =>
  typeof value === "string" && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(value);

// The audit checks semver semantics. Constrain the reporter to version tokens
// as well, without loading project dependencies in the issues-write job.
const version = String.raw`[vV]?(?:\d+|[xX*])(?:\.(?:\d+|[xX*])){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?`;
const comparator = `(?:(?:[<>]=?|[~^=]) *)?${version}`;
const rangeGroup = new RegExp(`^(?:${comparator}(?: +${comparator})*|${version} +- +${version})$`);

function safeRange(value) {
  return (
    typeof value === "string" &&
    /^[0-9A-Za-z.*+<>=~^| -]+$/.test(value) &&
    value.split("||").every((group) => rangeGroup.test(group.trim()))
  );
}

export function reportRows(rows) {
  if (!Array.isArray(rows)) throw new Error("Audit failed: invalid development advisory report.");
  return rows.map((row) => {
    const { ghsa, package: name, range, paths } = row ?? {};
    if (
      !advisoryId(ghsa) ||
      !packageName(name) ||
      !safeRange(range) ||
      !Array.isArray(paths) ||
      paths.length === 0 ||
      !paths.every((path) => {
        if (typeof path !== "string") return false;
        const [root, ...names] = path.split(">");
        return root === "." && names.at(-1) === name && names.every(packageName);
      })
    )
      throw new Error("Audit failed: invalid development advisory report.");
    return { ghsa, package: name, range, paths };
  });
}

export function formatReport(rows, includeRanges = true) {
  if (rows.length === 0) return recovered;
  return [
    "Nightly development dependency advisories",
    "",
    ...rows.flatMap(({ ghsa, package: name, range, paths }) => [
      `- ${ghsa} \`${name}\`${includeRanges ? ` \`${range}\`` : ""}`,
      ...paths.map((path) => `  - \`${path}\``),
    ]),
  ].join("\n");
}

export async function reportIssue(github, context, report) {
  const rows = reportRows(report);
  const body = formatReport(rows, false);
  const { owner, repo } = context.repo;
  const issues = await github.paginate(github.rest.issues.listForRepo, {
    owner,
    repo,
    state: "all",
    labels: label,
    per_page: 100,
  });
  const existing = issues.find((issue) => !issue.pull_request && issue.title === title);
  if (existing) {
    const target = { owner, repo, issue_number: existing.number };
    if (rows.length === 0 && existing.body !== recovered)
      await github.rest.issues.createComment({ ...target, body });
    if (existing.body !== body || (rows.length > 0 && existing.state === "closed"))
      await github.rest.issues.update({
        ...target,
        body,
        ...(rows.length > 0 ? { state: "open" } : {}),
      });
  } else if (rows.length > 0) {
    try {
      await github.rest.issues.createLabel({
        owner,
        repo,
        name: label,
        color: "7057ff",
        description: "Nightly development dependency advisories",
      });
    } catch (error) {
      if (error.status !== 422) throw error;
    }
    await github.rest.issues.create({ owner, repo, title, labels: [label], body });
  }
}
