import { createHash } from "node:crypto";
import { Kind, parse, print, visit } from "graphql/language";
import type { SelectionSetNode } from "graphql/language";
import type { ForgeManifest, ForgeBatchPlan, ForgeCheckResult } from "../../shared/forge-plugin";
import type { ForgeMatch, ForgeObservation, ForgeRemote, ForgeTransport } from "./forge.d";
import { expandForgeBatchQuery } from "../../shared/forge-batch-query";
import { expandForgeArguments, forgeJson, ForgeOutputLimitError } from "./forge-execution";
import type { ForgeAppLookup, ForgeDraftGateLookup } from "./forge-required-contexts";
import { githubDraftGate, requiredContextProgress } from "./forge-required-contexts";
import { forgeBranch, forgeTitle, forgeWebUrl, pullRequest } from "./forge";
import {
  forgeCheckOutcomes,
  forgeMergeCommits,
  forgeProject,
  forgeValue,
  reduceForgeChecks,
} from "./forge-mapping";

function selectsAliasedField(
  selection: SelectionSetNode | undefined,
  name: string,
  alias: string,
): boolean {
  return (
    selection?.selections.some((field) =>
      field.kind === Kind.INLINE_FRAGMENT
        ? selectsAliasedField(field.selectionSet, name, alias)
        : field.kind === Kind.FIELD && field.name.value === name && field.alias?.value === alias,
    ) ?? false
  );
}

function boundSelection(plan: ForgeBatchPlan): SelectionSetNode | undefined {
  const operation = parse(plan.bound, { maxTokens: 4096 }).definitions[0];
  const request =
    operation?.kind === Kind.OPERATION_DEFINITION
      ? operation.selectionSet.selections[0]
      : undefined;
  return request?.kind === Kind.FIELD ? request.selectionSet : undefined;
}

/** Older manifests keep their declared rollup semantics even on the same host. */
export function readsRequiredCheckPolicy(manifest: ForgeManifest): boolean {
  const plan = manifest.operations.batchStatus;
  if (!plan || manifest.checks.meaning !== "required") return false;
  return selectsAliasedField(boundSelection(plan), "baseRef", "foomRequiredCheckPolicy");
}

function isFoomGitHub(remote: ForgeRemote): boolean {
  return remote.host === "github.com" && remote.project.toLowerCase() === "scott-r-lindsey/foom";
}

interface CheckSource {
  value: unknown;
  checks: ForgeCheckResult;
  oid?: string;
}

/** GitHub uses the test merge commit's checks when it has reported status. */
function githubCheckSource(
  row: unknown,
  head: string,
  checks: ForgeCheckResult,
): CheckSource | undefined {
  const mergeable = forgeValue(row, ["mergeable"]);
  const commit = forgeValue(row, ["foomTestMergeCommit"]);
  if (commit === null && (mergeable === "MERGEABLE" || mergeable === "CONFLICTING"))
    return { value: row, checks };
  if (mergeable !== "MERGEABLE") return undefined;
  const oid = forgeValue(commit, ["oid"]);
  const parents = forgeValue(commit, ["parents", "nodes"]);
  const base = forgeValue(row, ["foomRequiredCheckPolicy", "target", "oid"]);
  if (
    typeof oid !== "string" ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(oid) ||
    forgeValue(commit, ["parents", "totalCount"]) !== 2 ||
    !Array.isArray(parents) ||
    parents.length !== 2 ||
    typeof base !== "string" ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(base) ||
    forgeValue(parents[0], ["oid"]) !== base ||
    forgeValue(parents[1], ["oid"]) !== head
  )
    return undefined;
  const rollup = forgeValue(commit, ["statusCheckRollup"]);
  if (rollup === null) return { value: row, checks };
  const rows = ["contexts", "nodes"];
  const pageComplete = ["contexts", "pageInfo", "hasNextPage"];
  const contexts = forgeValue(rollup, rows);
  if (
    Array.isArray(contexts) &&
    contexts.length === 0 &&
    forgeValue(rollup, pageComplete) === false
  )
    return { value: row, checks };
  return {
    value: rollup,
    checks: { ...checks, guards: [], nullAt: undefined, rows, pageComplete },
    oid,
  };
}

function checkCounts(value: unknown, result: ForgeCheckResult, head: string, number: number) {
  const outcomes = forgeCheckOutcomes(value, { ...result, required: undefined }, head, number);
  if (!outcomes) return null;
  const counts = { passed: 0, failed: 0, pending: 0 };
  for (const { conclusion } of outcomes) {
    if (conclusion === "none") {
      if (result.shape === "object") continue;
      return null;
    }
    counts[conclusion === "success" ? "passed" : conclusion === "failure" ? "failed" : "pending"]++;
  }
  return counts;
}

function batchConclusionSet(
  value: unknown,
  result: ForgeCheckResult,
  head: string,
  number: number,
) {
  const outcomes = forgeCheckOutcomes(value, result, head, number);
  if (!outcomes || outcomes.some(({ conclusion }) => conclusion === "pending")) return undefined;
  if (result.shape === "object") return outcomes[0]?.raw;
  const identities = outcomes.map(({ row, raw }) => {
    const type = forgeValue(row, ["__typename"]);
    const name = forgeValue(row, [type === "CheckRun" ? "name" : "context"]);
    return JSON.stringify([
      typeof type === "string" ? type : null,
      typeof name === "string" ? name : null,
      raw,
    ]);
  });
  return createHash("sha256").update(JSON.stringify(identities.sort())).digest("hex");
}

async function parseManifestBatch(
  value: unknown,
  manifest: ForgeManifest,
  plan: ForgeBatchPlan,
  remote: ForgeRemote,
  matches: readonly ForgeMatch[],
  defaultBranch: string | undefined,
  readsPolicy: boolean,
  lookupApp: ForgeAppLookup | undefined,
  lookupDraftGate: ForgeDraftGateLookup | undefined,
  numericSubject = false,
) {
  if (forgeValue(value, ["errors"]) !== undefined) return undefined;
  const repository = forgeValue(value, plan.repository);
  const reportedDefault = forgeValue(repository, plan.defaultBranch);
  if (!forgeBranch(reportedDefault)) return undefined;
  const mapping = plan.mapping ?? manifest.mapping;
  const readsTestMerge =
    readsPolicy &&
    selectsAliasedField(boundSelection(plan), "potentialMergeCommit", "foomTestMergeCommit");
  const projectId = (value: unknown) => {
    const parsed =
      plan.projectIdEncoding === "global-project-id" &&
      typeof value === "string" &&
      /^gid:\/\/gitlab\/Project\/[1-9][0-9]*$/u.test(value)
        ? Number(value.slice("gid://gitlab/Project/".length))
        : plan.projectIdEncoding
          ? undefined
          : value;
    return typeof parsed === "number" && Number.isSafeInteger(parsed) && parsed > 0
      ? parsed
      : undefined;
  };
  const observations = new Map<string, ForgeObservation>();
  for (const [index, match] of matches.entries()) {
    // Both trusted Git discovery and the sampled remote default exclude adoption/tracking.
    if (!numericSubject && (match.branch === defaultBranch || match.branch === reportedDefault))
      continue;
    let row = forgeValue(repository, [`p${String(index)}`]);
    if (row === undefined) return undefined;
    if (match.number === undefined) {
      const nodes = forgeValue(row, plan.nodes);
      const more = forgeValue(row, plan.pageComplete);
      if (!Array.isArray(nodes) || nodes.length > 2 || typeof more !== "boolean") return undefined;
      if (nodes.length !== 1 || more) continue;
      row = nodes[0];
    } else if (row === null) continue;
    const rawNumber = forgeValue(row, mapping.number);
    const number =
      plan.numberEncoding === "decimal-string"
        ? typeof rawNumber === "string" && /^[1-9][0-9]*$/u.test(rawNumber)
          ? Number(rawNumber)
          : undefined
        : rawNumber;
    const fields = mapping.projects;
    let source = forgeValue(row, plan.sourceProject);
    let sameProject: boolean;
    if (fields.mode === "numeric-project-ids") {
      const sourceId = projectId(forgeValue(row, fields.source));
      const targetId = projectId(forgeValue(row, fields.target));
      const contextId = plan.projectContext
        ? projectId(forgeValue(repository, plan.projectContext))
        : undefined;
      sameProject = sourceId !== undefined && sourceId === targetId && targetId === contextId;
      source = remote.project;
    } else {
      sameProject =
        forgeValue(row, plan.crossProject) === false &&
        typeof source === "string" &&
        forgeProject(source, manifest.remote.namespace) &&
        (manifest.remote.case === "exact"
          ? source === remote.project
          : source.toLowerCase() === remote.project.toLowerCase());
    }
    const branch = forgeValue(row, mapping.branch);
    if (
      !sameProject ||
      typeof source !== "string" ||
      (numericSubject ? !forgeBranch(branch) : branch !== match.branch) ||
      (match.number !== undefined && number !== match.number)
    )
      continue;
    const rawState = forgeValue(row, mapping.state);
    const pr = pullRequest({
      number,
      headSha: forgeValue(row, mapping.headSha),
      ...forgeMergeCommits(mapping, row),
      state:
        typeof rawState === "string" && Object.hasOwn(mapping.states, rawState)
          ? mapping.states[rawState]
          : undefined,
      requiredChecks: "unknown",
    });
    if (!pr || (match.number === undefined && pr.state !== "OPEN")) return undefined;
    const title = mapping.title ? forgeTitle(forgeValue(row, mapping.title)) : undefined;
    let url: string | undefined;
    try {
      url = forgeWebUrl(
        expandForgeArguments([plan.webUrl], { ...remote, number: pr.number })[0],
        remote.host,
      );
    } catch {
      // An oversized display template cannot suppress verified checks.
    }
    const policy = readsPolicy && pr.state === "OPEN" && match.number !== undefined;
    const checkSource: CheckSource | undefined =
      policy && readsTestMerge
        ? githubCheckSource(row, pr.headSha, plan.checks)
        : { value: row, checks: plan.checks };
    const observedChecks =
      match.number === undefined || !checkSource
        ? "unknown"
        : reduceForgeChecks(checkSource.value, checkSource.checks, pr.headSha, pr.number);
    const counts = checkSource
      ? checkCounts(checkSource.value, checkSource.checks, pr.headSha, pr.number)
      : null;
    const progress =
      policy && checkSource && observedChecks !== "unknown"
        ? await requiredContextProgress(
            forgeValue(row, ["foomRequiredCheckPolicy"]),
            checkSource.value,
            checkSource.checks,
            pr.headSha,
            pr.number,
            lookupApp,
            isFoomGitHub(remote) && forgeValue(row, ["foomIsDraft"]) === true,
            lookupDraftGate,
          )
        : undefined;
    const displayChecks =
      progress?.requiredChecks === "unknown"
        ? observedChecks
        : (progress?.requiredChecks ?? observedChecks);
    const requiredChecks =
      policy && !progress && (observedChecks === "success" || observedChecks === "none")
        ? "unknown"
        : (progress?.requiredChecks ?? observedChecks);
    if (counts && progress) counts.pending += progress.missing;

    const observedConclusionSet =
      !readsPolicy && requiredChecks === "failure"
        ? batchConclusionSet(row, plan.checks, pr.headSha, pr.number)
        : progress?.conclusionSet;
    const conclusionSet =
      observedConclusionSet !== undefined && checkSource?.oid !== undefined
        ? createHash("sha256")
            .update(JSON.stringify([checkSource.oid, observedConclusionSet]))
            .digest("hex")
        : observedConclusionSet;
    observations.set(match.branch, {
      ...pr,
      requiredChecks,
      ...(conclusionSet === undefined ? {} : { conclusionSet }),
      ...(manifest.requestLabel ? { requestLabel: manifest.requestLabel } : {}),
      ...(manifest.numberPrefix ? { numberPrefix: manifest.numberPrefix } : {}),
      checksMeaning: manifest.checks.meaning,
      ...(title === undefined ? {} : { title }),
      ...(url === undefined ? {} : { url }),
      board: {
        number: pr.number,
        ...(title === undefined ? {} : { title }),
        ...(url === undefined ? {} : { url }),
        sourceName: source,
        ...(manifest.requestLabel ? { requestLabel: manifest.requestLabel } : {}),
        ...(manifest.numberPrefix ? { numberPrefix: manifest.numberPrefix } : {}),
        checksMeaning: manifest.checks.meaning,
        requiredChecks: displayChecks,
        state: pr.state,
        checks: counts,
      },
    });
  }
  return observations;
}

/** Measure the exact request that will execute, including generated raw-field variables. */
function batchArguments(
  manifest: ForgeManifest,
  remote: ForgeRemote,
  matches: readonly ForgeMatch[],
) {
  const plan = manifest.operations.batchStatus;
  if (!plan) throw new Error("Missing batch plan");
  const [projectOwner, projectName] = remote.project.split("/");
  // Only Foom's repository substitutes a draft gate.
  const bound =
    isFoomGitHub(remote) || !plan.bound.includes("foomIsDraft:")
      ? plan.bound
      : print(
          visit(parse(plan.bound, { maxTokens: 4096 }), {
            Field: (field) =>
              field.name.value === "isDraft" && field.alias?.value === "foomIsDraft"
                ? null
                : undefined,
          }),
        );
  const query = expandForgeBatchQuery(
    plan.query,
    plan.discovery,
    bound,
    matches.map((match) => match.number),
    manifest.checks.meaning === "required",
  );
  const argv = expandForgeArguments(plan.command.argv, {
    ...remote,
    query,
    ...(projectOwner === undefined ? {} : { projectOwner }),
    ...(projectName === undefined ? {} : { projectName }),
  });
  // This append form is part of the closed GraphQL raw-field command grammar.
  argv.push(
    ...matches.flatMap((match, index) =>
      match.number === undefined ? ["-f", `b${String(index)}=${match.branch}`] : [],
    ),
  );
  if (argv.length > 64 || argv.reduce((size, arg) => size + Buffer.byteLength(arg), 0) > 65536)
    throw new Error("Batch arguments too large");
  return argv;
}

/** Largest prefix within the query and argv caps. Scheduling stays in the serial tracker. */
export function manifestBatchSize(
  manifest: ForgeManifest,
  remote: ForgeRemote,
  matches: readonly ForgeMatch[],
): number {
  const fits = (size: number) => {
    try {
      batchArguments(manifest, remote, matches.slice(0, size));
      return true;
    } catch {
      return false;
    }
  };
  const limit = Math.min(matches.length, 1000);
  let low = 0;
  let high = Math.min(1, limit);
  // Grow from a small request: expanding half of a 1000-checkout fleet just to
  // discover a 16 KiB cap wastes the serial worker's preparation budget.
  while (high < limit && fits(high)) {
    low = high;
    high = Math.min(limit, high * 2);
  }
  while (low < high) {
    const size = Math.ceil((low + high) / 2);
    if (fits(size)) low = size;
    else high = size - 1;
  }
  return low;
}

/** One bounded argv-array request; no CLI execution, retries or scheduling in the interpreter. */
export async function manifestForgeBatch(
  manifest: ForgeManifest,
  remote: ForgeRemote,
  transport: ForgeTransport,
  matches: readonly ForgeMatch[],
  defaultBranch: string | undefined,
  readsPolicy: boolean,
  lookupApp: ForgeAppLookup | undefined,
): Promise<ReadonlyMap<string, ForgeObservation> | undefined> {
  const plan = manifest.operations.batchStatus;
  if (
    !plan ||
    !forgeProject(remote.project, manifest.remote.namespace) ||
    matches.length === 0 ||
    matches.length > 1000 ||
    new Set(matches.map((match) => match.branch)).size !== matches.length ||
    matches.some(
      (match) =>
        !forgeBranch(match.branch) ||
        (match.number !== undefined && (!Number.isSafeInteger(match.number) || match.number <= 0)),
    )
  )
    return undefined;
  try {
    const argv = batchArguments(manifest, remote, matches);
    const value = forgeJson(await transport(argv), plan.command);
    return await parseManifestBatch(
      value,
      manifest,
      plan,
      remote,
      matches,
      defaultBranch,
      readsPolicy,
      lookupApp,
      isFoomGitHub(remote) && manifest.executables.length === 1 && manifest.executables[0] === "gh"
        ? githubDraftGate(transport)
        : undefined,
    );
  } catch (error) {
    if (error instanceof ForgeOutputLimitError) throw error;
    return undefined;
  }
}

/** A numeric decision subject may reference a same-repository PR from the default branch. */
export async function manifestGitHubNumber(
  manifest: ForgeManifest,
  remote: ForgeRemote,
  transport: ForgeTransport,
  number: number,
  lookupApp: ForgeAppLookup,
): Promise<ForgeObservation | undefined> {
  const plan = manifest.operations.batchStatus;
  if (!plan || !Number.isSafeInteger(number) || number <= 0) return undefined;
  // A bound query has no branch variable; the observation is keyed locally.
  const match = { branch: "", number };
  const value = forgeJson(await transport(batchArguments(manifest, remote, [match])), plan.command);
  const result = await parseManifestBatch(
    value,
    manifest,
    plan,
    remote,
    [match],
    undefined,
    true,
    lookupApp,
    isFoomGitHub(remote) ? githubDraftGate(transport) : undefined,
    true,
  );
  return result?.get(match.branch);
}
