import { createHash } from "node:crypto";
import type { ForgeCheckResult } from "../../shared/forge-plugin";
import type { AttentionCheckObservation, PullRequest } from "./forge.d";
import { forgeValue, reduceForgeChecks } from "./forge-mapping";

function integrationId(value: unknown): number | null | undefined {
  if (value === null) return null;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function appSlug(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z0-9-]{1,100}$/iu.test(value)
    ? value.toLowerCase()
    : undefined;
}

/** Read configured contexts from both sources on the PR's actual base ref. */
function requiredContexts(base: unknown) {
  const rules = forgeValue(base, ["rules", "nodes"]);
  if (
    forgeValue(base, ["rules", "pageInfo", "hasNextPage"]) !== false ||
    !Array.isArray(rules) ||
    rules.length > 100
  )
    return undefined;

  const contexts = new Map<string, { name: string; app: number | null }>();
  const appSlugs = new Map<number, string>();
  const add = (checks: unknown, classic: boolean) => {
    if (!Array.isArray(checks) || checks.length > 100) return false;
    for (const check of checks) {
      const name = forgeValue(check, ["context"]);
      const appValue = forgeValue(check, ["app"]);
      const app = integrationId(
        classic
          ? appValue === null
            ? null
            : forgeValue(appValue, ["databaseId"])
          : forgeValue(check, ["integrationId"]),
      );
      if (typeof name !== "string" || !name || name.length > 1024 || app === undefined)
        return false;
      const slug = appSlug(forgeValue(appValue, ["slug"]));
      if (app !== null && slug) appSlugs.set(app, slug);
      contexts.set(JSON.stringify([name, app]), { name, app });
      if (contexts.size > 100) return false;
    }
    return true;
  };

  const protection = forgeValue(base, ["branchProtectionRule"]);
  if (protection !== null) {
    const required = forgeValue(protection, ["requiresStatusChecks"]);
    if (typeof required !== "boolean") return undefined;
    if (required && !add(forgeValue(protection, ["requiredStatusChecks"]), true)) return undefined;
  }
  for (const rule of rules) {
    const type = forgeValue(rule, ["type"]);
    // These rules do not enumerate the check contexts they enforce.
    if (
      typeof type !== "string" ||
      ["UNKNOWN", "WORKFLOWS", "REQUIRED_WORKFLOW_STATUS_CHECKS"].includes(type)
    )
      return undefined;
    if (
      type === "REQUIRED_STATUS_CHECKS" &&
      !add(forgeValue(rule, ["parameters", "requiredStatusChecks"]), false)
    )
      return undefined;
  }
  // The non-admin view can reveal contexts hidden from the full protection rule.
  // It cannot attest the app, so disagreement leaves settlement unknown.
  const updateRule = forgeValue(base, ["refUpdateRule"]);
  if (updateRule !== null) {
    const names = forgeValue(updateRule, ["requiredStatusCheckContexts"]);
    const configured = new Set([...contexts.values()].map(({ name }) => name));
    if (
      names !== null &&
      (!Array.isArray(names) ||
        names.length > 100 ||
        names.some((name: unknown) => typeof name !== "string" || !configured.has(name)))
    )
      return undefined;
  }
  return { contexts, appSlugs };
}

/** Settle only required checks, including configured contexts absent from the head. */
export function requiredContextProgress(
  row: unknown,
  result: ForgeCheckResult,
  head: string,
  number: number,
):
  | ({ missing: number } & Pick<PullRequest, "requiredChecks"> & AttentionCheckObservation)
  | undefined {
  const policy = requiredContexts(forgeValue(row, ["foomRequiredCheckPolicy"]));
  const required = result.required;
  if (!policy || !required) return undefined;
  const { contexts, appSlugs } = policy;
  const rows = forgeValue(row, result.rows);
  const items = result.nullAt && forgeValue(row, result.nullAt) === null ? [] : rows;
  if (!Array.isArray(items)) return undefined;
  const itemResult = {
    ...result,
    guards: [],
    nullAt: undefined,
    pageComplete: undefined,
    rows: [],
  };
  const observed = items.flatMap((item: unknown) => {
    if (forgeValue(item, required) !== true) return [];
    const checkRun = forgeValue(item, ["__typename"]) === "CheckRun";
    const name = forgeValue(item, [checkRun ? "name" : "context"]);
    const app = checkRun
      ? integrationId(forgeValue(item, ["checkSuite", "app", "databaseId"]))
      : undefined;
    const creator = forgeValue(item, ["creator"]);
    const login = forgeValue(creator, ["login"]);
    const slug =
      !checkRun && forgeValue(creator, ["__typename"]) === "Bot" && typeof login === "string"
        ? appSlug(login.toLowerCase().replace(/\[bot\]$/u, ""))
        : undefined;
    return [{ item, name, app, slug, legacy: !checkRun }];
  });
  const accounted = new Set<unknown>();
  let missing = 0;
  let pending = false;
  let failed = false;
  const outcomes = new Set<string>();
  for (const [context, { name, app }] of contexts) {
    const slug = app === null ? undefined : appSlugs.get(app);
    const eligible = observed.filter(
      (check) =>
        check.name === name &&
        (app === null ||
          check.app === app ||
          // GitHub marks the status required, but may omit a comparable app identity.
          (check.legacy && (!slug || !check.slug || check.slug === slug))),
    );
    if (eligible.length === 0) missing++;
    for (const { item } of eligible) {
      accounted.add(item);
      const conclusion = reduceForgeChecks([item], itemResult, head, number);
      if (conclusion === "unknown" || conclusion === "none") return undefined;
      pending ||= conclusion === "pending";
      failed ||= conclusion === "failure";
      outcomes.add(
        JSON.stringify([
          context,
          forgeValue(item, ["__typename"]),
          forgeValue(item, ["conclusion"]) ?? forgeValue(item, ["state"]),
        ]),
      );
    }
  }
  // A required row absent from the configured set means the policy is incomplete.
  if (accounted.size !== observed.length) return undefined;
  if (missing || pending) return { missing, requiredChecks: "pending" };
  if (failed) {
    const conclusionSet = createHash("sha256")
      .update(JSON.stringify([...outcomes].sort()))
      .digest("hex");
    return { missing, requiredChecks: "failure", conclusionSet };
  }
  return { missing, requiredChecks: contexts.size === 0 ? "none" : "success" };
}
