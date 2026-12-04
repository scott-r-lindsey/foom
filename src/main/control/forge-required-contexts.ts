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

const foomActions = "/repos/scott-r-lindsey/foom/actions";

export function isFoomDraftActionsPath(path: string): boolean {
  return /^\/repos\/scott-r-lindsey\/foom\/actions\/(?:workflows\/ci\.yml\/runs\?event=pull_request&head_sha=(?:[a-f0-9]{40}|[a-f0-9]{64})&per_page=100|runs\/[1-9][0-9]*(?:\/attempts\/[1-9][0-9]*\/jobs\?per_page=100)?)$/u.test(
    path,
  );
}

export type ForgeDraftGateLookup = (head: string, number: number) => Promise<string | undefined>;

/** The commit rollup can retain jobs from superseded runs and attempts. */
export function githubDraftGate(transport: ForgeTransport): ForgeDraftGateLookup {
  const read = async (path: string): Promise<unknown> => {
    if (!isFoomDraftActionsPath(path)) return undefined;
    const argv = ["api", path, "--hostname", "github.com", "--method", "GET"];
    return forgeJson(await transport(argv, "check-identity"), {
      argv,
      jsonExitCodes: [0],
      bindNodeId: undefined,
      emptyDiagnostics: [],
    });
  };
  const list = async (path: string, key: string): Promise<readonly unknown[] | undefined> => {
    const value = await read(path);
    const rows = forgeValue(value, [key]);
    return Array.isArray(rows) &&
      rows.length <= 100 &&
      rows.length === forgeValue(value, ["total_count"])
      ? rows
      : undefined;
  };
  return async (head, number) => {
    try {
      const runs = await list(
        `${foomActions}/workflows/ci.yml/runs?event=pull_request&head_sha=${head}&per_page=100`,
        "workflow_runs",
      );
      if (!runs) return undefined;
      let latest: { row: unknown; order: number } | undefined;
      const orders = new Set<number>();
      for (const row of runs) {
        const prs = forgeValue(row, ["pull_requests"]);
        if (
          !Array.isArray(prs) ||
          !prs.some((pr: unknown) => forgeValue(pr, ["number"]) === number)
        )
          continue;
        const order = integrationId(forgeValue(row, ["run_number"]));
        if (
          !order ||
          orders.has(order) ||
          forgeValue(row, ["head_sha"]) !== head ||
          forgeValue(row, ["event"]) !== "pull_request"
        )
          return undefined;
        orders.add(order);
        if (!latest || order > latest.order) latest = { row, order };
      }
      const run = integrationId(forgeValue(latest?.row, ["id"]));
      const attempt = integrationId(forgeValue(latest?.row, ["run_attempt"]));
      if (!run || !attempt || forgeValue(latest?.row, ["status"]) !== "completed") return undefined;

      // The attempt-scoped endpoint proves job membership. GraphQL's
      // workflowRun.runAttempt can report the current attempt on older jobs.
      const runPath = `${foomActions}/runs/${String(run)}`;
      const jobs = await list(`${runPath}/attempts/${String(attempt)}/jobs?per_page=100`, "jobs");
      const gates = jobs?.filter((job) => forgeValue(job, ["name"]) === "Draft quality gate");
      if (gates?.length !== 1) return undefined;
      const [gate] = gates;
      if (
        forgeValue(gate, ["run_id"]) !== run ||
        forgeValue(gate, ["run_attempt"]) !== attempt ||
        forgeValue(gate, ["head_sha"]) !== head ||
        forgeValue(gate, ["status"]) !== "completed"
      )
        return undefined;
      // The jobs remain readable after a rerun supersedes their attempt.
      const current = await read(runPath);
      if (
        forgeValue(current, ["id"]) !== run ||
        forgeValue(current, ["head_sha"]) !== head ||
        forgeValue(current, ["run_attempt"]) !== attempt ||
        forgeValue(current, ["status"]) !== "completed"
      )
        return undefined;
      const raw = forgeValue(gate, ["conclusion"]);
      return typeof raw === "string" ? raw.toUpperCase() : undefined;
    } catch {
      // An unavailable or incomplete Actions response leaves the gate pending.
      return undefined;
    }
  };
}

/** Settle only required checks, including configured contexts absent from the rollup. */
export async function requiredContextProgress(
  base: unknown,
  value: unknown,
  result: ForgeCheckResult,
  head: string,
  number: number,
  lookupApp: ForgeAppLookup | undefined,
  foomDraft: boolean,
  lookupDraftGate: ForgeDraftGateLookup | undefined,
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
  let draftGate: Promise<string | undefined> | undefined;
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
      draftGate ??= lookupDraftGate?.(head, number);
      const raw = await draftGate;
      if (raw === undefined) missing++;
      else {
        const gate = { __typename: "CheckRun", status: "COMPLETED", conclusion: raw };
        const conclusion = reduceForgeChecks([gate], itemResult, head, number);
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
