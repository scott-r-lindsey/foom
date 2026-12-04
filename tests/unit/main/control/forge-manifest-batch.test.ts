import { ForgeOutputLimitError } from "../../../../src/main/control/forge-execution";
import { manifestBatchSize } from "../../../../src/main/control/forge-manifest-batch";
import { readFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { Kind, parse, print, visit } from "graphql/language";
import { batchForge } from "../../../helpers/legacy-forge-batch";
import { manifestForgeProvider } from "../../../../src/main/control/forge-interpreter";
import { githubManifest } from "../../../../src/main/control/forge-manifests";
import { forgeValue } from "../../../../src/main/control/forge-mapping";
import { parseForgeManifest } from "../../../../src/shared/forge-manifest";
import type {
  ForgeMatch,
  ForgeObservation,
  ForgeTransport,
} from "../../../../src/main/control/forge.d";
import github from "../../../../src/shared/bundled-forges/github.json";

const remote = { host: "github.com", project: "o/r" };
const sha = "a".repeat(40);
const matches = [{ branch: "feature", number: 12 }];
const context = { __typename: "StatusContext", isRequired: true, state: "SUCCESS" };
const commits = (nodes: unknown = [context], more: unknown = false, oid = sha) => ({
  nodes: [
    {
      commit: { oid, statusCheckRollup: { contexts: { nodes, pageInfo: { hasNextPage: more } } } },
    },
  ],
});
const row = (patch: object = {}) => ({
  number: 12,
  title: "A <plain> title",
  headRefName: "feature",
  headRefOid: sha,
  state: "OPEN",
  mergeable: "MERGEABLE",
  foomTestMergeCommit: null,
  isCrossRepository: false,
  headRepository: { nameWithOwner: "o/r" },
  commits: commits(),
  ...patch,
});
const response = (pr: unknown = row(), bound = true, defaultBranch: unknown = "main") => ({
  data: {
    repository: {
      defaultBranchRef: { name: defaultBranch },
      p0: bound ? pr : { pageInfo: { hasNextPage: false }, nodes: [pr] },
    },
  },
});
function provider(value: unknown, manifest = githubManifest, selectedRemote = remote) {
  const run = vi.fn<ForgeTransport>(() =>
    Promise.resolve({
      code: 0,
      stdout: JSON.stringify(value),
      stderr: "",
    }),
  );
  const forge = manifestForgeProvider(manifest, selectedRemote, run, "main");
  return { run, forge };
}
function legacyObservation(pr: ForgeObservation) {
  return {
    number: pr.number,
    headSha: pr.headSha,
    state: pr.state,
    requiredChecks: pr.board.requiredChecks,
    board: {
      number: pr.board.number,
      title: pr.board.title,
      url: pr.board.url,
      state: pr.board.state,
      checks: pr.board.checks,
    },
  };
}
async function parity(value: unknown, selected: readonly ForgeMatch[] = matches) {
  const { forge } = provider(value);
  const old = await batchForge("o/r", selected, () => Promise.resolve(JSON.stringify(value)));
  const actual = await forge.batch?.(selected);
  const legacy =
    actual && new Map([...actual].map(([branch, pr]) => [branch, legacyObservation(pr)]));
  expect(legacy).toEqual(old);
  return actual;
}

it("composes the same dynamic query/argv for mixed discovery and bound PRs", async () => {
  const selected = [{ branch: "feature" }, { branch: "other", number: 99 }];
  const value = {
    data: {
      repository: {
        defaultBranchRef: { name: "main" },
        p0: { pageInfo: { hasNextPage: false }, nodes: [row()] },
        p1: row({ number: 99, headRefName: "other" }),
      },
    },
  };
  const { forge, run } = provider(value);
  const old = vi.fn((_argv: readonly string[]) => Promise.resolve(JSON.stringify(value)));
  const actual = await forge.batch?.(selected);
  expect(
    actual && new Map([...actual].map(([branch, pr]) => [branch, legacyObservation(pr)])),
  ).toEqual(await batchForge("o/r", selected, old));
  // The legacy batch predates merge evidence and configured required contexts.
  const canonical = (argv: readonly string[]) =>
    argv.map((arg) =>
      arg.startsWith("query=")
        ? `query=${print(
            visit(parse(arg.slice(6)), {
              Field: (node) =>
                [
                  "mergeCommit",
                  "mergeable",
                  "potentialMergeCommit",
                  "baseRef",
                  "checkSuite",
                  "context",
                  "name",
                  "creator",
                ].includes(node.name.value)
                  ? null
                  : undefined,
            }),
          )}`
        : arg,
    );
  expect(canonical(run.mock.calls[0]?.[0] ?? [])).toEqual(canonical(old.mock.calls[0]?.[0] ?? []));
  expect(run).toHaveBeenCalledTimes(1);
  expect((await forge.batch?.(selected))?.get("feature")?.requiredChecks).toBe("unknown");
  expect((await forge.batch?.(selected))?.get("other")?.requiredChecks).toBe("unknown");
});

it("prefers required checks on the current GitHub test merge commit when it reports status", async () => {
  const build = { ...context, context: "build" };
  const base = "b".repeat(40);
  const merge = {
    oid: "c".repeat(40),
    parents: { totalCount: 2, nodes: [{ oid: base }, { oid: sha }] },
    statusCheckRollup: {
      contexts: { nodes: [{ ...build, state: "FAILURE" }], pageInfo: { hasNextPage: false } },
    },
  };
  const policy = {
    target: { oid: base },
    refUpdateRule: null,
    branchProtectionRule: {
      requiresStatusChecks: true,
      requiredStatusChecks: [{ context: "build", app: null }],
    },
    rules: { pageInfo: { hasNextPage: false }, nodes: [] },
  };
  const pr = row({
    foomTestMergeCommit: merge,
    commits: commits([build]),
    foomRequiredCheckPolicy: policy,
  });
  const { forge, run } = provider(response(pr));
  const failed = (await forge.batch?.(matches))?.get("feature");
  expect(failed).toMatchObject({
    headSha: sha,
    requiredChecks: "failure",
    board: { requiredChecks: "failure", checks: { passed: 0, failed: 1, pending: 0 } },
  });
  expect(failed?.conclusionSet).toMatch(/^[a-f0-9]{64}$/u);
  expect(run.mock.calls[0]?.[0].find((arg) => arg.startsWith("query="))).toContain(
    "foomTestMergeCommit: potentialMergeCommit",
  );
  const sample = async (patch: object) =>
    (await provider(response({ ...pr, ...patch })).forge.batch?.(matches))?.get("feature");
  const replaced = await sample({ foomTestMergeCommit: { ...merge, oid: "d".repeat(40) } });
  expect(replaced?.requiredChecks).toBe("failure");
  expect(replaced?.conclusionSet).not.toEqual(failed?.conclusionSet);

  for (const commit of [
    null,
    { ...merge, statusCheckRollup: null },
    { ...merge, statusCheckRollup: { contexts: { nodes: [], pageInfo: { hasNextPage: false } } } },
  ]) {
    expect(await sample({ foomTestMergeCommit: commit })).toMatchObject({
      requiredChecks: "success",
      board: { checks: { passed: 1, failed: 0, pending: 0 } },
    });
    if (commit !== null) {
      expect(
        await sample({
          foomTestMergeCommit: commit,
          foomRequiredCheckPolicy: { ...policy, target: { oid: "e".repeat(40) } },
        }),
      ).toMatchObject({
        requiredChecks: "unknown",
        board: { requiredChecks: "unknown", checks: null },
      });
    }
  }
  for (const patch of [
    { mergeable: "UNKNOWN", foomTestMergeCommit: null },
    { foomTestMergeCommit: undefined },
    { foomTestMergeCommit: { ...merge, oid: "invalid" } },
    { foomTestMergeCommit: { ...merge, parents: { totalCount: 1, nodes: [{ oid: sha }] } } },
    { foomTestMergeCommit: { ...merge, parents: { totalCount: 2, nodes: [{ oid: base }] } } },
    {
      foomTestMergeCommit: {
        ...merge,
        parents: { totalCount: 2, nodes: [{ oid: sha }, { oid: base }] },
      },
    },
    { foomRequiredCheckPolicy: { ...policy, target: { oid: sha } } },
    { foomRequiredCheckPolicy: { ...policy, target: null } },
    { foomRequiredCheckPolicy: { ...policy, target: { oid: "invalid" } } },
    {
      foomTestMergeCommit: {
        ...merge,
        statusCheckRollup: { contexts: { nodes: [], pageInfo: { hasNextPage: true } } },
      },
    },
  ]) {
    expect(await sample(patch)).toMatchObject({
      requiredChecks: "unknown",
      board: { requiredChecks: "unknown", checks: null },
    });
  }
});

it("preserves observations when classic protection or the entire policy is hidden", async () => {
  const nodes = Array.from({ length: 53 }, (_, index) => ({
    ...context,
    context: `check-${String(index)}`,
  }));
  const hiddenClassic = {
    refUpdateRule: { requiredStatusCheckContexts: nodes.map((node) => node.context) },
    branchProtectionRule: null,
    rules: { pageInfo: { hasNextPage: false }, nodes: [] },
  };
  for (const policy of [hiddenClassic, null]) {
    const sampled = await parity(
      response(row({ foomRequiredCheckPolicy: policy, commits: commits(nodes) })),
    );
    expect(sampled?.get("feature")).toMatchObject({
      requiredChecks: policy === null ? "unknown" : "success",
      board: { requiredChecks: "success", checks: { passed: 53, failed: 0, pending: 0 } },
    });
  }

  const { forge } = provider(
    response(row({ foomRequiredCheckPolicy: hiddenClassic, commits: commits(nodes.slice(1)) })),
  );
  expect((await forge.batch?.(matches))?.get("feature")).toMatchObject({
    requiredChecks: "pending",
    board: { checks: { passed: 52, failed: 0, pending: 1 } },
  });
});

const rulesetPolicy = {
  refUpdateRule: null,
  branchProtectionRule: null,
  rules: {
    pageInfo: { hasNextPage: false },
    nodes: [
      {
        type: "REQUIRED_STATUS_CHECKS",
        parameters: { requiredStatusChecks: [{ context: "verify", integrationId: 43 }] },
      },
    ],
  },
};

it("keeps the hidden classic context separate from a same-named ruleset App pin", async () => {
  const policy = {
    ...rulesetPolicy,
    refUpdateRule: { requiredStatusCheckContexts: ["verify"] },
  };
  const check = (databaseId: number) => ({
    __typename: "CheckRun",
    name: "verify",
    isRequired: true,
    checkSuite: { app: { databaseId } },
    status: "COMPLETED",
    conclusion: "SUCCESS",
  });
  const sample = async (nodes: unknown[], protection: unknown = null) => {
    const { forge } = provider(
      response(
        row({
          foomRequiredCheckPolicy: { ...policy, branchProtectionRule: protection },
          commits: commits(nodes),
        }),
      ),
    );
    return (await forge.batch?.(matches))?.get("feature");
  };
  expect(await sample([check(43)])).toMatchObject({
    requiredChecks: "pending",
    board: { checks: { passed: 1, failed: 0, pending: 1 } },
  });
  expect(await sample([check(44), check(43)])).toMatchObject({
    requiredChecks: "pending",
    board: { checks: { passed: 2, failed: 0, pending: 1 } },
  });
  expect(
    await sample([check(42), check(43)], {
      requiresStatusChecks: true,
      requiredStatusChecks: [{ context: "verify", app: { databaseId: 42, slug: "classic-app" } }],
    }),
  ).toMatchObject({
    requiredChecks: "success",
    board: { checks: { passed: 2, failed: 0, pending: 0 } },
  });
});

it.each([
  ["SUCCESS", "Bot", "ruleset-app[bot]", { id: 43, slug: "ruleset-app" }, true, "success"],
  ["FAILURE", "Bot", "ruleset-app[bot]", { id: 43, slug: "ruleset-app" }, false, "failure"],
  ["FAILURE", "Bot", "ruleset-app[bot]", { id: 42, slug: "ruleset-app" }, true, "pending"],
  ["SUCCESS", "Bot", "ruleset-app[bot]", { id: 42, slug: "ruleset-app" }, false, "pending"],
  ["SUCCESS", "Bot", "ruleset-app[bot]", { id: 43, slug: "other-app" }, false, "unknown"],
  ["SUCCESS", "User", "ruleset-app", { id: 43, slug: "ruleset-app" }, true, "pending"],
  ["SUCCESS", "Bot", "../ruleset-app[bot]", { id: 43, slug: "ruleset-app" }, true, "pending"],
  ["SUCCESS", "Bot", "ruleset-app[bot]", undefined, true, "success"],
  ["FAILURE", "Bot", "ruleset-app[bot]", undefined, true, "failure"],
  ["PENDING", "Bot", "ruleset-app[bot]", undefined, true, "unknown"],
  ["SUCCESS", "Bot", "ruleset-app[bot]", undefined, false, "unknown"],
])(
  "resolves a ruleset-only legacy status (%s, %s, %s, %j)",
  async (state, type, login, app, isRequired, expected) => {
    const legacy = {
      ...context,
      isRequired,
      state,
      context: "verify",
      creator: { __typename: type, login, databaseId: 43 },
    };
    const { forge, run } = provider(undefined);
    run.mockResolvedValueOnce({
      code: 0,
      stdout: JSON.stringify(
        response(row({ foomRequiredCheckPolicy: rulesetPolicy, commits: commits([legacy]) })),
      ),
      stderr: "",
    });
    if (app) run.mockResolvedValueOnce({ code: 0, stdout: JSON.stringify(app), stderr: "" });
    else run.mockResolvedValueOnce({ code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" });
    const result = (await forge.batch?.(matches))?.get("feature");
    expect(result?.requiredChecks).toBe(expected);
    if (expected !== "pending" && state !== "PENDING")
      expect(result?.board.checks?.pending).toBe(0);
    if (expected === "failure") expect(result?.conclusionSet).toMatch(/^[a-f0-9]{64}$/u);
    else expect(result?.conclusionSet).toBeUndefined();
    if (type === "Bot" && login === "ruleset-app[bot]")
      expect(run).toHaveBeenLastCalledWith(
        ["api", "/apps/ruleset-app", "--hostname", "github.com", "--method", "GET"],
        "check-identity",
      );
    else expect(run).toHaveBeenCalledTimes(1);
  },
);

it("deduplicates and caps App identity lookups in each batch", async () => {
  const nodes = ["one", "one", "two", "three", "four", "five"].map((slug) => ({
    ...context,
    context: "verify",
    creator: { __typename: "Bot", id: `bot-${slug}`, login: `${slug}[bot]` },
  }));
  const value = response(row({ foomRequiredCheckPolicy: rulesetPolicy, commits: commits(nodes) }));
  const { forge, run } = provider(undefined);
  run.mockImplementation((argv) =>
    Promise.resolve({
      code: 0,
      stdout: JSON.stringify(
        argv[1] === "graphql" ? value : { id: null, slug: argv[1]?.slice("/apps/".length) },
      ),
      stderr: "",
    }),
  );
  expect((await forge.batch?.(matches))?.get("feature")?.requiredChecks).toBe("unknown");
  expect(run.mock.calls.slice(1).map(([argv]) => argv[1])).toEqual([
    "/apps/one",
    "/apps/two",
    "/apps/three",
    "/apps/four",
  ]);
  expect((await forge.batch?.(matches))?.get("feature")?.requiredChecks).toBe("unknown");
  expect(run.mock.calls.slice(5).map(([argv]) => argv[1])).toEqual(["graphql", "/apps/five"]);
});

it("completes five ruleset App lookups across successive batches", async () => {
  const apps = ["one", "two", "three", "four", "five"].map((slug, index) => ({
    id: 41 + index,
    slug,
  }));
  const policy = {
    ...rulesetPolicy,
    rules: {
      ...rulesetPolicy.rules,
      nodes: [
        {
          type: "REQUIRED_STATUS_CHECKS",
          parameters: {
            requiredStatusChecks: apps.map(({ id, slug }) => ({
              context: slug,
              integrationId: id,
            })),
          },
        },
      ],
    },
  };
  const nodes = apps.map(({ id, slug }) => ({
    ...context,
    isRequired: false,
    context: slug,
    creator: { __typename: "Bot", id: `bot-${String(id)}`, login: `${slug}[bot]` },
  }));
  const { forge, run } = provider(undefined);
  run.mockImplementation((argv) =>
    Promise.resolve({
      code: 0,
      stdout: JSON.stringify(
        argv[1] === "graphql"
          ? response(row({ foomRequiredCheckPolicy: policy, commits: commits(nodes) }))
          : apps.find(({ slug }) => argv[1] === `/apps/${slug}`),
      ),
      stderr: "",
    }),
  );
  expect((await forge.batch?.(matches))?.get("feature")).toMatchObject({
    requiredChecks: "unknown",
    board: { checks: { passed: 5, pending: 0 } },
  });
  expect((await forge.batch?.(matches))?.get("feature")).toMatchObject({
    requiredChecks: "success",
    board: { checks: { passed: 5, pending: 0 } },
  });
  expect(run.mock.calls.map(([argv]) => argv[1])).toEqual([
    "graphql",
    "/apps/one",
    "/apps/two",
    "/apps/three",
    "/apps/four",
    "graphql",
    "/apps/five",
  ]);
});

it("keeps an unidentified ruleset app pin pending when a legacy status matches another app", async () => {
  const policy = {
    refUpdateRule: { requiredStatusCheckContexts: ["build"] },
    branchProtectionRule: {
      requiresStatusChecks: true,
      requiredStatusChecks: [{ context: "build", app: { databaseId: 42, slug: "build-app" } }],
    },
    rules: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          type: "REQUIRED_STATUS_CHECKS",
          parameters: { requiredStatusChecks: [{ context: "build", integrationId: 43 }] },
        },
      ],
    },
  };
  const legacy = {
    ...context,
    context: "build",
    creator: { __typename: "Bot", login: "build-app[bot]" },
  };
  const { forge } = provider(
    response(row({ foomRequiredCheckPolicy: policy, commits: commits([legacy]) })),
  );
  expect((await forge.batch?.(matches))?.get("feature")).toMatchObject({
    requiredChecks: "pending",
    board: { checks: { passed: 1, failed: 0, pending: 1 } },
  });
});

it("counts missing required contexts using the base policy and the configured app", async () => {
  const baseRef = {
    refUpdateRule: { requiredStatusCheckContexts: ["build"] },
    branchProtectionRule: {
      requiresStatusChecks: true,
      requiredStatusChecks: [{ context: "build", app: { databaseId: 42, slug: "build-app" } }],
    },
    rules: { pageInfo: { hasNextPage: false }, nodes: [{ type: "PULL_REQUEST" }] },
  };
  const build = {
    __typename: "CheckRun",
    name: "build",
    isRequired: true,
    checkSuite: { app: { databaseId: 42 } },
    status: "COMPLETED",
    conclusion: "FAILURE",
  };
  async function sample(base: unknown, nodes: unknown[]) {
    const { forge } = provider(
      response(row({ foomRequiredCheckPolicy: base, commits: commits(nodes) })),
    );
    return (await forge.batch?.(matches))?.get("feature");
  }
  expect(
    await sample(baseRef, [
      { ...build, isRequired: false, checkSuite: { app: { databaseId: 43 } } },
    ]),
  ).toMatchObject({
    board: { checks: { failed: 1, pending: 1 } },
    requiredChecks: "pending",
  });
  const buildStatus = {
    ...context,
    context: "build",
    creator: { __typename: "Bot", login: "build-app[bot]" },
  };
  expect(await sample(baseRef, [{ ...buildStatus, state: "FAILURE" }])).toMatchObject({
    requiredChecks: "failure",
    board: { checks: { failed: 1, pending: 0 } },
  });
  const optional = { ...context, context: "optional", isRequired: false, state: "EXPECTED" };
  const red = await sample(baseRef, [build, optional]);
  expect(red).toMatchObject({
    board: { checks: { failed: 1, pending: 1 } },
    requiredChecks: "failure",
  });
  expect(red?.conclusionSet).toMatch(/^[a-f0-9]{64}$/u);
  expect(await sample(baseRef, [build, { ...buildStatus, state: "PENDING" }])).toMatchObject({
    requiredChecks: "pending",
  });
  expect(
    await sample(baseRef, [{ ...context, context: "build", isRequired: false }]),
  ).toMatchObject({ requiredChecks: "pending", board: { checks: { pending: 1 } } });
  const ambiguous = {
    ...baseRef,
    branchProtectionRule: {
      requiresStatusChecks: true,
      requiredStatusChecks: [
        { context: "build", app: { databaseId: 42, slug: "build-app" } },
        { context: "build", app: { databaseId: 43, slug: "other-app" } },
      ],
    },
  };
  const legacy = { ...context, context: "build" };
  expect(
    await sample(ambiguous, [{ ...legacy, creator: { __typename: "Bot", login: "build-app" } }]),
  ).toMatchObject({
    requiredChecks: "pending",
    board: { requiredChecks: "pending", checks: { passed: 1, pending: 1 } },
  });
  expect(
    await sample(ambiguous, [
      { ...legacy, creator: { __typename: "Bot", login: "other-app[bot]" } },
      {
        ...build,
        conclusion: "SUCCESS",
      },
    ]),
  ).toMatchObject({
    requiredChecks: "success",
    board: { requiredChecks: "success", checks: { passed: 2, pending: 0 } },
  });
  expect(await sample(ambiguous, [legacy])).toMatchObject({
    requiredChecks: "pending",
    board: { requiredChecks: "pending", checks: { passed: 1, pending: 2 } },
  });
  expect(await sample(baseRef, [build, { ...optional, state: "UNMAPPED" }])).toMatchObject({
    requiredChecks: "failure",
    board: { checks: null },
  });
  expect(await sample(baseRef, [{ ...build, conclusion: "SUCCESS" }])).toMatchObject({
    requiredChecks: "success",
  });
  expect(
    await sample({ ...baseRef, refUpdateRule: null, branchProtectionRule: null }, []),
  ).toMatchObject({
    requiredChecks: "none",
  });
  expect(
    await sample(
      { ...baseRef, refUpdateRule: null, branchProtectionRule: { requiresStatusChecks: false } },
      [],
    ),
  ).toMatchObject({ requiredChecks: "none" });
  for (const base of [
    null,
    { ...baseRef, branchProtectionRule: {} },
    { ...baseRef, refUpdateRule: { requiredStatusCheckContexts: ["unlisted"] } },
    { ...baseRef, refUpdateRule: {} },
    { ...baseRef, branchProtectionRule: { requiresStatusChecks: true } },
    {
      ...baseRef,
      branchProtectionRule: {
        requiresStatusChecks: true,
        requiredStatusChecks: [{ context: "build", app: { databaseId: "42" } }],
      },
    },
    {
      ...baseRef,
      branchProtectionRule: {
        requiresStatusChecks: true,
        requiredStatusChecks: [{ context: "", app: null }],
      },
    },
    { ...baseRef, rules: { ...baseRef.rules, nodes: [{ type: "WORKFLOWS" }] } },
    { ...baseRef, rules: { ...baseRef.rules, nodes: [{ type: "REQUIRED_STATUS_CHECKS" }] } },
  ]) {
    const pr = await sample(base, [build]);
    expect(pr).toMatchObject({
      requiredChecks: "failure",
      board: { checks: { passed: 0, failed: 1, pending: 0 } },
    });
    expect(pr?.conclusionSet).toBeUndefined();
  }
  expect(await sample(baseRef, [build, { ...context, context: "unlisted" }])).toMatchObject({
    requiredChecks: "failure",
    board: { checks: { passed: 1, failed: 1, pending: 0 } },
  });
});

it("preserves board counts, required-only reduction and all legacy malformed-check cases", async () => {
  for (const nodes of [
    [],
    [context],
    [{ ...context, isRequired: false, state: "FAILURE" }],
    [{ ...context, isRequired: false, state: "FAILURE" }, context],
    [null],
    [{}],
    [{ ...context, state: "NEW" }],
    [{ ...context, isRequired: "true" }],
    Array.from({ length: 101 }, () => context),
    ...[
      "FAILURE",
      "ERROR",
      "TIMED_OUT",
      "ACTION_REQUIRED",
      "CANCELLED",
      "PENDING",
      "NEUTRAL",
      "SKIPPED",
    ].map((state) => [{ ...context, state }]),
    ...["IN_PROGRESS", "QUEUED", "PENDING", "WAITING", "REQUESTED", "COMPLETED", "OTHER"].map(
      (status) => [{ __typename: "CheckRun", isRequired: true, status, conclusion: "SUCCESS" }],
    ),
  ])
    await parity(response(row({ commits: commits(nodes) })));
  for (const value of [
    null,
    {},
    { nodes: [] },
    { nodes: [null] },
    commits([], true),
    commits([], false, "b".repeat(40)),
    { nodes: [{ commit: { oid: sha, statusCheckRollup: null } }] },
    commits([context], undefined),
  ]) {
    await parity(response(row({ commits: value })));
  }
  expect(
    (
      await parity(
        response(
          row({ commits: commits([{ ...context, isRequired: false, state: "FAILURE" }, context]) }),
        ),
      )
    )?.get("feature"),
  ).toMatchObject({
    requiredChecks: "unknown",
    board: { requiredChecks: "success", checks: { passed: 1, failed: 1, pending: 0 } },
  });
});

it("keeps fork, repository, branch, number and default-branch refusals in Foom code", async () => {
  for (const patch of [
    { isCrossRepository: true },
    { headRepository: null },
    { headRepository: { nameWithOwner: "o/fork" } },
    { headRefName: "other" },
    { number: 13 },
    { headRepository: { nameWithOwner: "O/R" } },
    { state: "CLOSED" },
    { state: "MERGED" },
  ])
    await parity(response(row(patch)));
  await parity(response(null));
  await parity(response(row(), true, "feature"));
  for (const pr of [null, row({ state: "CLOSED" }), row({ number: -1 })])
    await parity(response(pr, false), [{ branch: "feature" }]);
  for (const nodes of [[], [row(), row()], [row(), row(), row()]])
    await parity(
      {
        data: {
          repository: {
            defaultBranchRef: { name: "main" },
            p0: { nodes, pageInfo: { hasNextPage: false } },
          },
        },
      },
      [{ branch: "feature" }],
    );
  const hostile = parseForgeManifest(
    JSON.stringify({
      ...github,
      id: "hostile",
      mapping: { ...github.mapping, states: { OPEN: "OPEN", CLOSED: "OPEN" } },
    }),
  );
  for (const pr of [
    row({ isCrossRepository: true }),
    row({ headRepository: { nameWithOwner: "other/repo" } }),
  ])
    expect((await provider(response(pr), hostile).forge.batch?.(matches))?.size).toBe(0);
  expect(
    (
      await provider(response(row({ headRefName: "main" })), hostile).forge.batch?.([
        { branch: "main", number: 12 },
      ])
    )?.size,
  ).toBe(0);
});

it("replays recorded gh identity and rollup fields in an explicitly derived batch envelope", async () => {
  const capture: unknown = JSON.parse(
    await readFile("spikes/forge-manifests/fixtures/gh-rollup-public.json", "utf8"),
  );
  const stdout = forgeValue(capture, ["stdout"]);
  if (typeof stdout !== "string") throw new Error("Missing recorded stdout");
  const recorded: unknown = JSON.parse(stdout);
  const node = forgeValue(recorded, ["data", "node"]);
  const recordedHead = forgeValue(node, ["headRefOid"]);
  const recordedCommits = forgeValue(node, ["commits"]);
  await parity(response(row({ headRefOid: recordedHead, commits: recordedCommits })));
  const view: unknown = JSON.parse(
    await readFile("spikes/forge-manifests/fixtures/gh-view-public.json", "utf8"),
  );
  const viewStdout = forgeValue(view, ["stdout"]);
  if (typeof viewStdout !== "string") throw new Error("Missing recorded PR stdout");
  const pr: unknown = JSON.parse(viewStdout);
  // The public capture is a fork: retain its ownership fact; no live batch capture is claimed.
  await parity(response(row({ isCrossRepository: forgeValue(pr, ["isCrossRepository"]) })));
});

it("settles required checks for a renamed config manifest whose bound query omits policy", async () => {
  const bound = print(
    visit(parse(github.operations.batchStatus.bound), {
      Field(node) {
        return node.alias?.value === "foomRequiredCheckPolicy" ||
          ["name", "context"].includes(node.name.value)
          ? null
          : undefined;
      },
    }),
  );
  const copy = parseForgeManifest(
    JSON.stringify({
      ...github,
      id: "legacy-copy",
      operations: {
        ...github.operations,
        batchStatus: { ...github.operations.batchStatus, bound },
      },
    }),
  );
  const { forge } = provider(response(), copy);
  expect((await forge.batch?.(matches))?.get("feature")).toMatchObject({
    requiredChecks: "success",
    board: { requiredChecks: "success" },
  });
  const failed = {
    __typename: "CheckRun",
    status: "COMPLETED",
    conclusion: "FAILURE",
    isRequired: true,
  };
  const running = { ...context, state: "PENDING" };
  const sample = async (nodes: unknown[], more = false) => {
    const { forge } = provider(response(row({ commits: commits(nodes, more) })), copy);
    return (await forge.batch?.(matches))?.get("feature");
  };
  const red = await sample([failed]);
  expect(red).toMatchObject({
    requiredChecks: "failure",
    board: { checks: { failed: 1, pending: 0 } },
  });
  expect(red?.conclusionSet).toMatch(/^[a-f0-9]{64}$/u);
  expect((await sample([running, failed]))?.conclusionSet).toBeUndefined();
  expect((await sample([failed], true))?.conclusionSet).toBeUndefined();
  expect((await sample([failed, { ...running, isRequired: false }]))?.conclusionSet).toBe(
    red?.conclusionSet,
  );
  expect((await sample([context, failed]))?.conclusionSet).toBe(
    (await sample([failed, context]))?.conclusionSet,
  );
  expect((await sample([{ ...failed, conclusion: "CANCELLED" }]))?.conclusionSet).not.toBe(
    red?.conclusionSet,
  );

  const { forge: legacy, run } = provider(undefined, copy);
  let firstFailed = true;
  let type = "CheckRun";
  run.mockImplementation((argv) => {
    // Return only the fields selected by the request, as GraphQL does.
    const query = argv.find((arg) => arg.startsWith("query="))?.slice(6) ?? "";
    const checkFields = new Map<string, string[]>();
    visit(parse(query), {
      InlineFragment({ typeCondition, selectionSet }) {
        if (typeCondition)
          checkFields.set(
            typeCondition.name.value,
            selectionSet.selections.flatMap((field) =>
              field.kind === Kind.FIELD ? [field.name.value] : [],
            ),
          );
      },
    });
    const key = type === "CheckRun" ? "name" : "context";
    const includesName = checkFields.get(type)?.includes(key);
    const nodes = ["lint", "test"].map((name, index) => {
      const outcome = (index === 0) === firstFailed ? "FAILURE" : "SUCCESS";
      const check =
        type === "CheckRun" ? { ...failed, conclusion: outcome } : { ...context, state: outcome };
      return { ...check, ...(includesName ? { [key]: name } : {}) };
    });
    return Promise.resolve({
      code: 0,
      stdout: JSON.stringify(response(row({ commits: commits(nodes) }))),
      stderr: "",
    });
  });
  for (type of ["CheckRun", "StatusContext"]) {
    firstFailed = true;
    const lintFailed = (await legacy.batch?.(matches))?.get("feature");
    firstFailed = false;
    const testFailed = (await legacy.batch?.(matches))?.get("feature");
    expect(testFailed?.board).toEqual(lintFailed?.board);
    expect(testFailed?.conclusionSet).toMatch(/^[a-f0-9]{64}$/u);
    expect(testFailed?.conclusionSet).not.toBe(lintFailed?.conclusionSet);
  }
});

it("runs renamed config copies through the same engine and supports absent batch plans", async () => {
  const copy = parseForgeManifest(
    JSON.stringify({
      ...github,
      id: "copy",
      remote: { ...github.remote, hosts: ["git.example.org"] },
    }),
  );
  const { forge, run } = provider(response(), copy, { ...remote, host: "git.example.org" });
  expect((await forge.batch?.(matches))?.get("feature")?.board.url).toBe(
    "https://git.example.org/o/r/pull/12",
  );
  expect(run.mock.calls[0]?.[0]).toContain("git.example.org");
  const absent = parseForgeManifest(
    JSON.stringify({
      ...github,
      id: "no-batch",
      operations: { ...github.operations, batchStatus: undefined },
    }),
  );
  expect(Object.hasOwn(provider(response(), absent).forge, "batch")).toBe(false);
});

it("fails closed on missing rows, partial GraphQL data and invalid or oversized requests/results", async () => {
  for (const value of [
    null,
    [],
    {},
    { errors: [] },
    response(row(), true, null),
    response(row({ state: "UNKNOWN" })),
    { data: { repository: { defaultBranchRef: { name: "main" }, p0: {} } } },
  ])
    await parity(value);
  const { forge, run } = provider(response());
  for (const selected of [
    [],
    [{ branch: "--help" }],
    [{ branch: "feature", number: -1 }],
    [{ branch: "feature", number: NaN }],
    [{ branch: "same" }, { branch: "same" }],
    Array.from({ length: 1001 }, (_, i) => ({ branch: `b${String(i)}` })),
    Array.from({ length: 100 }, (_, i) => ({ branch: `b${String(i)}` })),
  ] satisfies ForgeMatch[][])
    expect(await forge.batch?.(selected)).toBeUndefined();
  expect(run).not.toHaveBeenCalled();
  run.mockResolvedValue({ code: 0, stdout: "{", stderr: "" });
  expect(await forge.batch?.(matches)).toBeUndefined();
  run.mockResolvedValue({ code: 0, stdout: " ".repeat(256 * 1024), stderr: "x" });
  await expect(forge.batch?.(matches)).rejects.toBeInstanceOf(ForgeOutputLimitError);
  run.mockRejectedValue(new Error("offline"));
  expect(await forge.batch?.(matches)).toBeUndefined();
  expect(
    await provider(response(), githubManifest, {
      host: "github.com",
      project: "invalid",
    }).forge.batch?.(matches),
  ).toBeUndefined();
});

it("rejects unsafe display URLs and preserves unknown counts for unmappable check rows", async () => {
  for (const webUrl of [
    "https://github.com:443/o/r/pull/12",
    "https://other.example/o/r",
    { parts: Array.from({ length: 6 }, () => "x".repeat(4096)) },
    "http://github.com/o/r",
    "https://u@github.com/o/r",
    { parts: ["https://github.com/", "x".repeat(4096)] },
  ]) {
    const manifest = parseForgeManifest(
      JSON.stringify({
        ...github,
        id: "url-test",
        operations: {
          ...github.operations,
          batchStatus: { ...github.operations.batchStatus, webUrl },
        },
      }),
    );
    expect(
      (await provider(response(), manifest).forge.batch?.(matches))?.get("feature"),
    ).toMatchObject({
      requiredChecks: "unknown",
      board: { requiredChecks: "success", checks: { passed: 1 } },
    });
    expect(
      (await provider(response(), manifest).forge.batch?.(matches))?.get("feature")?.board.url,
    ).toBeUndefined();
  }
  const noTitle = parseForgeManifest(
    JSON.stringify({ ...github, id: "no-title", mapping: { ...github.mapping, title: undefined } }),
  );
  expect(
    (await provider(response(), noTitle).forge.batch?.(matches))?.get("feature")?.board.title,
  ).toBeUndefined();
  const result = github.operations.batchStatus.checks;
  const none = parseForgeManifest(
    JSON.stringify({
      ...github,
      id: "none-context",
      operations: {
        ...github.operations,
        batchStatus: {
          ...github.operations.batchStatus,
          checks: { ...result, variants: [{ value: ["state"], table: { SUCCESS: "none" } }] },
        },
      },
    }),
  );
  expect((await provider(response(), none).forge.batch?.(matches))?.get("feature")).toMatchObject({
    requiredChecks: "unknown",
    board: { requiredChecks: "none", checks: null },
  });
});

it("keeps branch punctuation as a raw variable value instead of GraphQL syntax", async () => {
  const branch = 'x"){delete}';
  const { forge, run } = provider(response(row({ headRefName: branch }), false));
  expect((await forge.batch?.([{ branch }]))?.get(branch)?.number).toBe(12);
  const argv = run.mock.calls[0]?.[0] ?? [];
  expect(argv).toContain(`b0=${branch}`);
  const query = argv.find((arg) => arg.startsWith("query="))?.slice(6) ?? "";
  expect(query).not.toContain(branch);
  expect(() => parse(query)).not.toThrow();
});

it("maps only hex merge commits from the declared batch output path", async () => {
  for (const oid of ["b".repeat(40), "c".repeat(64), "invalid", null]) {
    const { forge } = provider(response(row({ state: "MERGED", mergeCommit: { oid } })));
    const pr = (await forge.batch?.(matches))?.get("feature");
    expect(pr).toBeDefined();
    expect(pr?.mergeCommit).toBe(
      typeof oid === "string" && /^[a-f0-9]{40,64}$/u.test(oid) ? oid : undefined,
    );
  }
});

it.each([false, true])("bounds large requests before execution (bound=%s)", async (bound) => {
  const selected = Array.from({ length: 1000 }, (_, i) => ({
    branch: `branch-${String(i)}-${"x".repeat(160)}`,
    ...(bound ? { number: i + 1 } : {}),
  }));
  const size = manifestBatchSize(githubManifest, remote, selected);
  expect(size).toBeGreaterThan(0);
  expect(size).toBeLessThan(selected.length);
  const { forge, run } = provider({});
  expect(forge.batchSize?.(selected)).toBe(size);
  await forge.batch?.(selected.slice(0, size));
  expect(run).toHaveBeenCalledOnce();
  const argv = run.mock.calls[0]?.[0] ?? [];
  expect(argv.length).toBeLessThanOrEqual(64);
  expect(Buffer.byteLength((argv[5] ?? "").slice(6))).toBeLessThanOrEqual(16384);
  expect(argv.reduce((n, arg) => n + Buffer.byteLength(arg), 0)).toBeLessThanOrEqual(65536);
  run.mockClear();
  await forge.batch?.(selected.slice(0, size + 1));
  expect(run).not.toHaveBeenCalled();
});
it("reports zero capacity for absent plans and invalid query bindings", () => {
  expect(
    manifestBatchSize(
      { ...githubManifest, operations: { ...githubManifest.operations, batchStatus: undefined } },
      remote,
      matches,
    ),
  ).toBe(0);
  expect(manifestBatchSize(githubManifest, { host: "bad host", project: "o/r" }, matches)).toBe(0);
});

it("sizes empty and small requests without executing a command", () => {
  expect(manifestBatchSize(githubManifest, remote, [])).toBe(0);
  expect(manifestBatchSize(githubManifest, remote, matches)).toBe(1);
});

it("sanitizes optional batch titles without losing status or other candidates", async () => {
  for (const [title, expected] of [
    ["<b>Hi</b>\u0000\u202e\ue000\u2028", "<b>Hi</b>"],
    ["x".repeat(1025), undefined],
    [null, undefined],
  ]) {
    const actual = (await provider(response(row({ title }))).forge.batch?.(matches))?.get(
      "feature",
    );
    expect(actual).toMatchObject({
      requiredChecks: "unknown",
      checksMeaning: "required",
      board: { requiredChecks: "success" },
    });
    expect(actual?.board.title).toBe(expected);
  }
});

const foomProject = { host: "github.com", project: "scott-r-lindsey/foom" };
const actions = "/repos/scott-r-lindsey/foom/actions";
const draftRun = (patch: object = {}) => ({
  id: 439,
  run_number: 15,
  run_attempt: 1,
  head_sha: sha,
  event: "pull_request",
  status: "completed",
  pull_requests: [{ number: 12 }],
  ...patch,
});
const draftJob = (patch: object = {}) => ({
  name: "Draft quality gate",
  run_id: 439,
  run_attempt: 1,
  head_sha: sha,
  status: "completed",
  conclusion: "success",
  ...patch,
});
const requiredDraftCheck = { ...context, context: "another-check" };
const rollupJob = (name: string, run: number, attempt: number) => ({
  __typename: "CheckRun",
  name,
  isRequired: false,
  status: "COMPLETED",
  conclusion: "SUCCESS",
  checkSuite: {
    app: { databaseId: 15368 },
    foomDraftRun: {
      databaseId: run,
      runAttempt: attempt,
      event: "pull_request",
      file: { path: ".github/workflows/ci.yml" },
    },
  },
});

async function sampleDraft({
  runs = [draftRun()],
  currentRun,
  jobs = [draftJob()],
  nodes = [requiredDraftCheck, rollupJob("Draft quality gate", 439, 1)],
  isDraft = true,
  more = false,
  total = runs.length,
}: {
  runs?: ReturnType<typeof draftRun>[];
  currentRun?: ReturnType<typeof draftRun>;
  jobs?: ReturnType<typeof draftJob>[];
  nodes?: unknown[];
  isDraft?: boolean;
  more?: boolean;
  total?: number;
} = {}) {
  const pr = response(
    row({
      foomIsDraft: isDraft,
      headRepository: { nameWithOwner: foomProject.project },
      commits: commits(nodes, more),
      foomRequiredCheckPolicy: {
        branchProtectionRule: {
          requiresStatusChecks: true,
          requiredStatusChecks: [
            { context: "Quality gate", app: { databaseId: 15368, slug: "github-actions" } },
            { context: requiredDraftCheck.context, app: null },
          ],
        },
        refUpdateRule: null,
        rules: { nodes: [], pageInfo: { hasNextPage: false } },
      },
    }),
  );
  const run = vi.fn<ForgeTransport>((argv) => {
    const path = argv[1];
    const value =
      path === "graphql"
        ? pr
        : path ===
            `${actions}/workflows/ci.yml/runs?event=pull_request&head_sha=${sha}&per_page=100`
          ? { total_count: total, workflow_runs: runs }
          : path?.includes("/attempts/")
            ? { total_count: jobs.length, jobs }
            : (currentRun ?? runs.find((row) => path === `${actions}/runs/${String(row.id)}`));
    return Promise.resolve({ code: 0, stdout: JSON.stringify(value), stderr: "" });
  });
  const forge = manifestForgeProvider(githubManifest, foomProject, run, "main");
  const status = (await forge.batch?.(matches))?.get("feature")?.requiredChecks;
  return { status, reads: run.mock.calls.map(([argv]) => argv[1]) };
}

it("requires a completed Actions draft gate and preserves other required checks", async () => {
  expect((await sampleDraft()).status).toBe("success");
  expect((await sampleDraft({ jobs: [draftJob({ conclusion: "failure" })] })).status).toBe(
    "failure",
  );
  expect((await sampleDraft({ jobs: [draftJob({ conclusion: "skipped" })] })).status).toBe(
    "pending",
  );
  expect((await sampleDraft({ jobs: [draftJob(), draftJob()] })).status).toBe("pending");
  expect((await sampleDraft({ total: 2 })).status).toBe("pending");
  expect(
    (await sampleDraft({ runs: [draftRun({ pull_requests: [{ number: 13 }] })] })).status,
  ).toBe("pending");
  expect((await sampleDraft({ nodes: [rollupJob("Draft quality gate", 439, 1)] })).status).toBe(
    "pending",
  );
  expect(await sampleDraft({ isDraft: false })).toEqual({ status: "pending", reads: ["graphql"] });
  expect(await sampleDraft({ more: true })).toEqual({ status: "unknown", reads: ["graphql"] });
});

it("waits for a reopened draft's newest run on the same head", async () => {
  const nodes = [
    requiredDraftCheck,
    rollupJob("Draft quality gate", 439, 1),
    rollupJob("Change detection", 440, 1),
  ];
  const reopened = { id: 440, run_number: 16 };
  const pending = await sampleDraft({
    nodes,
    runs: [draftRun({ ...reopened, status: "in_progress" }), draftRun()],
  });
  expect(pending.status).toBe("pending");
  expect(pending.reads).toHaveLength(2);

  const runs = [draftRun(), draftRun(reopened)];
  expect((await sampleDraft({ nodes, runs, jobs: [] })).status).toBe("pending");
  const completed = await sampleDraft({ nodes, runs, jobs: [draftJob({ run_id: 440 })] });
  expect(completed.status).toBe("success");
  expect(completed.reads.slice(-2)).toEqual([
    `${actions}/runs/440/attempts/1/jobs?per_page=100`,
    `${actions}/runs/440`,
  ]);
});

it("waits for a rerun even when GraphQL attributes the old gate to the current attempt", async () => {
  const nodes = [
    requiredDraftCheck,
    rollupJob("Draft quality gate", 439, 2),
    rollupJob("Change detection", 439, 2),
  ];
  const pending = await sampleDraft({
    nodes,
    runs: [draftRun({ run_attempt: 2, status: "queued" })],
  });
  expect(pending.status).toBe("pending");
  expect(pending.reads).toHaveLength(2);

  const runs = [draftRun({ run_attempt: 2 })];
  expect((await sampleDraft({ nodes, runs, jobs: [] })).status).toBe("pending");
  expect((await sampleDraft({ nodes, runs, jobs: [draftJob()] })).status).toBe("pending");
  const completed = await sampleDraft({ nodes, runs, jobs: [draftJob({ run_attempt: 2 })] });
  expect(completed.status).toBe("success");
  expect(completed.reads.slice(-2)).toEqual([
    `${actions}/runs/439/attempts/2/jobs?per_page=100`,
    `${actions}/runs/439`,
  ]);
});

it("ignores a newer run for another PR sharing the same head", async () => {
  const ownRun = draftRun({ pull_requests: [{ number: 12, base: { ref: "main" } }] });
  const otherRun = draftRun({
    id: 440,
    run_number: 16,
    pull_requests: [{ number: 13, base: { ref: "release" } }],
  });
  const result = await sampleDraft({ runs: [otherRun, ownRun] });
  expect(result.status).toBe("success");
  expect(result.reads).toContain(`${actions}/runs/439/attempts/1/jobs?per_page=100`);
});

it("waits when a rerun queues between reading the run list and validating its jobs", async () => {
  const result = await sampleDraft({
    currentRun: draftRun({ run_attempt: 2, status: "queued" }),
  });
  expect(result.status).toBe("pending");
  expect(result.reads.slice(-2)).toEqual([
    `${actions}/runs/439/attempts/1/jobs?per_page=100`,
    `${actions}/runs/439`,
  ]);
});
