import type { ForgeCommand, ForgeManifest, ForgePlan } from "../../shared/forge-plugin";
import type {
  ForgeBindings,
  ForgeProvider,
  ForgeRemote,
  ForgeTransport,
  PullRequest,
} from "./forge.d";
import { forgeBranch, pullRequest } from "./forge";
import {
  forgeDisplay,
  forgeIdentity,
  forgeMergeCommits,
  forgeValue,
  reduceForgeChecks,
} from "./forge-mapping";
import {
  manifestBatchSize,
  manifestForgeBatch,
  readsRequiredCheckPolicy,
} from "./forge-manifest-batch";
import { githubStatusApps, type ForgeAppIdentities } from "./forge-required-contexts";
import { expandForgeArguments, forgeJson } from "./forge-execution";

/** Fixed workflow; ownership and final identity checks cannot be changed by output tables. */
export function manifestForgeProvider(
  manifest: ForgeManifest,
  remote: ForgeRemote,
  transport: ForgeTransport,
  defaultBranch?: string,
  appIdentities: ForgeAppIdentities = new Map(),
  identityScope = remote.host,
): ForgeProvider {
  const readsPolicy = readsRequiredCheckPolicy(manifest);
  const execute = async (command: ForgeCommand, bindings: ForgeBindings, optionalDisplay = false) =>
    forgeJson(
      await (optionalDisplay
        ? transport(expandForgeArguments(command.argv, bindings), true)
        : transport(expandForgeArguments(command.argv, bindings))),
      command,
    );
  const base = { host: remote.host, project: remote.project };
  const identity = (row: unknown) => forgeIdentity(manifest, row, remote);
  async function checks(plan: ForgePlan, candidate: PullRequest) {
    let nodeId: string | undefined;
    let value: unknown;
    for (const command of plan.commands) {
      value = await execute(command, {
        ...base,
        number: candidate.number,
        ...(nodeId === undefined ? {} : { nodeId }),
        ...(plan.query === undefined ? {} : { query: plan.query }),
      });
      if (command.bindNodeId) {
        const bound = forgeValue(value, command.bindNodeId);
        if (typeof bound !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_+/=-]{0,199}$/u.test(bound))
          throw new Error("Invalid node identity");
        nodeId = bound;
      }
    }
    return reduceForgeChecks(value, plan.result, candidate.headSha, candidate.number);
  }
  async function lookup(
    branch: string | undefined,
    number: number | undefined,
    state: "open" | "all",
  ) {
    if (
      (branch !== undefined && (!forgeBranch(branch) || branch === defaultBranch)) ||
      (branch === undefined && number === undefined) ||
      (number !== undefined && (!Number.isSafeInteger(number) || number <= 0))
    )
      return undefined;
    try {
      const raw = await execute(
        number === undefined
          ? manifest.operations.lookupByBranch[state]
          : manifest.operations.refresh,
        {
          ...base,
          ...(branch === undefined ? {} : { branch }),
          ...(number === undefined ? {} : { number }),
        },
      );
      const row: unknown =
        number === undefined ? (Array.isArray(raw) && raw.length === 1 ? raw[0] : undefined) : raw;
      const found = identity(row);
      if (
        !found ||
        !found.sameRepository ||
        (branch !== undefined && found.branch !== branch) ||
        (number !== undefined && found.number !== number) ||
        (number === undefined && state === "open" && found.state !== "OPEN")
      )
        return undefined;
      const candidate = pullRequest({
        number: found.number,
        headSha: forgeValue(row, manifest.mapping.headSha),
        ...forgeMergeCommits(manifest.mapping, row),
        state: found.state,
        requiredChecks: "unknown",
      });
      if (!candidate) return undefined;
      let requiredChecks: PullRequest["requiredChecks"] = "unknown";
      try {
        requiredChecks = await checks(manifest.checks.primary, candidate);
      } catch {
        if (manifest.checks.fallback) {
          try {
            requiredChecks = await checks(manifest.checks.fallback, candidate);
          } catch {
            /* Unknown checks preserve PR identity. */
          }
        }
      }
      const refreshed = await execute(manifest.operations.refresh, {
        ...base,
        number: candidate.number,
      });
      const verified = identity(refreshed);
      if (
        !verified ||
        !verified.sameRepository ||
        verified.branch !== found.branch ||
        verified.number !== candidate.number ||
        verified.state !== candidate.state ||
        forgeValue(refreshed, manifest.mapping.headSha) !== candidate.headSha ||
        [manifest.mapping.mergeCommit, manifest.mapping.squashCommit].some(
          (path) => path !== undefined && forgeValue(refreshed, path) !== forgeValue(row, path),
        )
      )
        return undefined;
      let display = {};
      if (manifest.operations.display) {
        try {
          const row = await execute(
            manifest.operations.display,
            { ...base, number: candidate.number },
            true,
          );
          const enriched = identity(row);
          if (
            enriched?.sameRepository &&
            enriched.number === candidate.number &&
            enriched.branch === found.branch &&
            enriched.state === candidate.state &&
            forgeValue(row, manifest.mapping.headSha) === candidate.headSha
          ) {
            display = forgeDisplay(manifest, row, remote);
          }
        } catch {
          // Optional display failures cannot change verified status.
        }
      }
      return {
        ...candidate,
        ...(manifest.requestLabel ? { requestLabel: manifest.requestLabel } : {}),
        ...(manifest.numberPrefix ? { numberPrefix: manifest.numberPrefix } : {}),
        requiredChecks,
        checksMeaning: manifest.checks.meaning,
        ...display,
      };
    } catch {
      return undefined;
    }
  }
  return {
    routedHost: remote.host,
    minimumIntervalMs: manifest.minimumIntervalSeconds * 1000,
    readsRequiredCheckPolicy: readsPolicy,
    batchSize: (matches) => manifestBatchSize(manifest, remote, matches),
    ...(manifest.operations.batchStatus
      ? ({
          batch: (matches) =>
            manifestForgeBatch(
              manifest,
              remote,
              transport,
              matches,
              defaultBranch,
              readsPolicy,
              readsPolicy && manifest.executables.length === 1 && manifest.executables[0] === "gh"
                ? githubStatusApps(transport, remote.host, appIdentities, identityScope)
                : undefined,
            ),
        } satisfies Pick<ForgeProvider, "batch">)
      : {}),
    async resolve(number) {
      if (!Number.isSafeInteger(number) || number <= 0) return undefined;
      try {
        const row = await execute(manifest.operations.resolveNumber, { ...base, number });
        const resolved = identity(row);
        if (!resolved || resolved.number !== number) return undefined;
        return {
          branch: resolved.branch,
          state: resolved.state,
          sameRepository: resolved.sameRepository,
        };
      } catch {
        return undefined;
      }
    },
    lookup: (branch, number, state = "open") => lookup(branch, number, state),
    lookupNumber: (number) => lookup(undefined, number, "all"),
  };
}
