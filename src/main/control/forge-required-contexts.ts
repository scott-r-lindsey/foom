import { createHash } from "node:crypto";
import type { ForgeCheckResult } from "../../shared/forge-plugin";
import type { AttentionCheckObservation, ForgeTransport, PullRequest } from "./forge.d";
import { forgeJson } from "./forge-execution";
import { forgeValue, reduceForgeChecks } from "./forge-mapping";

function integrationId(value: unknown): number | null | undefined {
  if (value === null) return null;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function appSlug(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9-]{1,100}$/u.test(value)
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

  const contexts = new Map<string, { name: string; app: number | null | "hidden" }>();
  const appIds = new Map<string, number>();
  const pins = new Map<string, Set<number | null>>();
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
      if (app !== null && slug) appIds.set(slug, app);
      const apps = pins.get(name) ?? new Set<number | null>();
      apps.add(app);
      pins.set(name, apps);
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
  // The non-admin view exposes classic context names without their App pins.
  // Keep that requirement separate even when a ruleset supplies the same name.
  const names = new Set([...contexts.values()].map(({ name }) => name));
  const updateRule = forgeValue(base, ["refUpdateRule"]);
  if (updateRule !== null) {
    const reported = forgeValue(updateRule, ["requiredStatusCheckContexts"]);
    if (reported !== null) {
      if (!Array.isArray(reported) || reported.length > 100) return undefined;
      for (const name of reported) {
        if (typeof name !== "string" || !name || name.length > 1024) return undefined;
        if (protection !== null) {
          if (!names.has(name)) return undefined;
          continue;
        }
        contexts.set(JSON.stringify([name, "hidden"]), { name, app: "hidden" });
        if (contexts.size > 100) return undefined;
        names.add(name);
      }
    }
  }
  return { contexts, appIds, names, pins };
}

export type ForgeAppIdentities = Map<string, { app: number | undefined; until: number }>;
export type ForgeAppLookup = (
  slug: string,
  botId: string | undefined,
) => Promise<number | undefined>;

/** Four new lookups per batch. Reuse verified identities for the same bot across polls. */
export function githubStatusApps(
  transport: ForgeTransport,
  host: string,
  identities: ForgeAppIdentities,
  scope: string,
): ForgeAppLookup {
  const apps = new Map<string, number | undefined>();
  return async (slug, botId) => {
    const key = JSON.stringify([scope, slug, botId]);
    if (apps.has(key)) return apps.get(key);
    const cached = identities.get(key);
    if (cached && cached.until > Date.now()) return cached.app;
    if (apps.size >= 4) return undefined;
    let app: number | undefined;
    try {
      // A Bot database ID belongs to the account. Use the actual GitHub App record.
      const argv = ["api", `/apps/${slug}`, "--hostname", host, "--method", "GET"];
      const value = forgeJson(await transport(argv, "check-identity"), {
        argv,
        jsonExitCodes: [0],
        bindNodeId: undefined,
        emptyDiagnostics: [],
      });
      if (appSlug(forgeValue(value, ["slug"])) === slug)
        app = integrationId(forgeValue(value, ["id"])) ?? undefined;
    } catch {
      // The bound rollup may still identify a required status.
    }
    apps.set(key, app);
    if (botId !== undefined) {
      if (identities.size >= 1000) {
        const oldest = identities.keys().next().value;
        if (oldest !== undefined) identities.delete(oldest);
      }
      // Briefly defer failed lookups so an unavailable App cannot block later ones.
      identities.set(key, { app, until: Date.now() + (app === undefined ? 120000 : 900000) });
    }
    return app;
  };
}

// On Foom's draft PRs, the same CI workflow publishes its affected-validation
// gate under a different name. Reject lookalikes and ambiguous workflow runs.
function foomDraftGate(items: readonly unknown[]) {
  let latest: { item: unknown; run: number; attempt: number } | undefined;
  let ambiguous = false;
  for (const item of items) {
    if (
      forgeValue(item, ["__typename"]) !== "CheckRun" ||
      forgeValue(item, ["name"]) !== "Draft quality gate" ||
      forgeValue(item, ["checkSuite", "app", "databaseId"]) !== 15368
    )
      continue;
    const workflow = forgeValue(item, ["checkSuite", "foomDraftRun"]);
    if (
      forgeValue(workflow, ["file", "path"]) !== ".github/workflows/ci.yml" ||
      forgeValue(workflow, ["event"]) !== "pull_request"
    )
      continue;
    const run = integrationId(forgeValue(workflow, ["databaseId"]));
    const attempt = integrationId(forgeValue(workflow, ["runAttempt"]));
    if (!run || !attempt || (latest && latest.run !== run)) return undefined;
    if (!latest || attempt > latest.attempt) {
      latest = { item, run, attempt };
      ambiguous = false;
    } else if (attempt === latest.attempt) ambiguous = true;
  }
  return ambiguous ? undefined : latest?.item;
}

/** Settle only required checks, including configured contexts absent from the rollup. */
export async function requiredContextProgress(
  base: unknown,
  value: unknown,
  result: ForgeCheckResult,
  head: string,
  number: number,
  lookupApp: ForgeAppLookup | undefined,
  foomDraft = false,
): Promise<
  | ({ missing: number } & Pick<PullRequest, "requiredChecks"> & AttentionCheckObservation)
  | undefined
> {
  const policy = requiredContexts(base);
  const required = result.required;
  if (!policy || !required) return undefined;
  const { contexts, appIds, names, pins } = policy;
  const rows = forgeValue(value, result.rows);
  const items = result.nullAt && forgeValue(value, result.nullAt) === null ? [] : rows;
  if (!Array.isArray(items)) return undefined;
  const itemResult = {
    ...result,
    required: undefined,
    guards: [],
    nullAt: undefined,
    pageComplete: undefined,
    rows: [],
  };
  const observed = [];
  const checkItems: readonly unknown[] = items;
  const draftGate = foomDraft ? foomDraftGate(checkItems) : undefined;
  for (const item of checkItems) {
    const marked = forgeValue(item, required) === true;
    const type = forgeValue(item, ["__typename"]);
    const checkRun = type === "CheckRun";
    const name = forgeValue(item, [checkRun ? "name" : "context"]);
    if (typeof name !== "string" || !names.has(name)) {
      if (marked) return undefined;
      continue;
    }
    const creator = forgeValue(item, ["creator"]);
    const login = forgeValue(creator, ["login"]);
    const slug =
      type === "StatusContext" &&
      forgeValue(creator, ["__typename"]) === "Bot" &&
      typeof login === "string"
        ? appSlug(login.replace(/\[bot\]$/iu, ""))
        : undefined;
    const apps = pins.get(name);
    const pinned = apps !== undefined && apps.size > Number(apps.has(null));
    if (!marked && (!slug || !pinned)) continue;
    let app: number | null | undefined;
    if (checkRun) app = integrationId(forgeValue(item, ["checkSuite", "app", "databaseId"]));
    else if (slug) {
      const id = forgeValue(creator, ["id"]);
      const botId =
        typeof id === "string" && /^[A-Za-z0-9_+/-]{1,199}={0,2}$/u.test(id) ? id : undefined;
      app = appIds.get(slug) ?? (pinned ? await lookupApp?.(slug, botId) : undefined);
    }
    observed.push({
      item,
      name,
      app,
      marked,
      conclusion: reduceForgeChecks([item], itemResult, head, number),
      unresolved: pinned && slug !== undefined && app === undefined,
    });
  }
  let missing = 0;
  let pending = false;
  let failed = false;
  const outcomes = new Set<string>();
  for (const [context, { name, app }] of contexts) {
    if (
      foomDraft &&
      name === "Quality gate" &&
      (app === null || app === 15368 || (app === "hidden" && !pins.has(name)))
    ) {
      if (draftGate === undefined) missing++;
      else {
        const conclusion = reduceForgeChecks([draftGate], itemResult, head, number);
        const raw = forgeValue(draftGate, ["conclusion"]);
        if (conclusion === "unknown" || conclusion === "none") return undefined;
        pending ||= conclusion === "pending" || (conclusion === "success" && raw !== "SUCCESS");
        failed ||= conclusion === "failure";
        outcomes.add(JSON.stringify([context, "Draft quality gate", raw]));
      }
      continue;
    }
    const sameName = observed.filter((row) => row.name === name);
    const eligible = sameName.filter(({ app: actualApp, marked }) => {
      // GitHub can mark every row of the same name required. A ruleset pin and
      // the name-only classic view cannot establish which App classic requires.
      if (app === "hidden") return marked && !pins.has(name);
      return app === null ? marked : actualApp === app;
    });
    if (
      typeof app === "number" &&
      eligible.length === 0 &&
      sameName.some((row) => row.unresolved)
    ) {
      const [candidate] = sameName;
      // GitHub's flag can settle a lone requirement when the App lookup is
      // unavailable. Same-named requirements or statuses need an exact match.
      if (
        !candidate?.marked ||
        sameName.length !== 1 ||
        pins.get(name)?.size !== 1 ||
        contexts.has(JSON.stringify([name, "hidden"])) ||
        (candidate.conclusion !== "success" && candidate.conclusion !== "failure")
      )
        return { missing: 0, requiredChecks: "unknown" };
      eligible.push(candidate);
    }
    if (eligible.length === 0) missing++;
    for (const { item, conclusion } of eligible) {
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
  if (missing || pending) return { missing, requiredChecks: "pending" };
  if (failed) {
    const conclusionSet = createHash("sha256")
      .update(JSON.stringify([...outcomes].sort()))
      .digest("hex");
    return { missing, requiredChecks: "failure", conclusionSet };
  }
  return { missing, requiredChecks: contexts.size === 0 ? "none" : "success" };
}
