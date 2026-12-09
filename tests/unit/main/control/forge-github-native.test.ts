import { createServer, request } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { ForgeHttps } from "../../../../src/main/control/forge-https";
import { atomicPrivate, privateDirectory } from "../../../../src/node-common/private-files";
import {
  gitLabNativeRestriction,
  readGitLabCredential,
} from "../../../../src/main/control/forge-gitlab-credential";
import { ForgeTracking } from "../../../../src/main/control/forge-tracking";
import { ForgeRuntime } from "../../../../src/main/control/forge-runtime";
import {
  FORGE_OUTPUT_LIMIT,
  ForgeOutputLimitError,
} from "../../../../src/main/control/forge-execution";
import { forgeValue } from "../../../../src/main/control/forge-mapping";
import type { Settings } from "../../../../src/shared/setup";

const secret = "fixture_" + "x".repeat(30);
const reflectedTitle = `${secret.slice(0, 8)}\u200b${secret.slice(8, 16)}\u0000${secret.slice(16)}`;
const host = "github.com";
const repo = "https://github.com/o/r";
const head = "a".repeat(40);
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
  vi.restoreAllMocks();
});

async function server(reply: (req: IncomingMessage, res: ServerResponse) => void) {
  const root = "tests/fixtures/vendor-installer";
  const [cert, key] = await Promise.all([
    readFile(join(root, "cert.pem")),
    readFile(join(root, "key.pem")),
  ]);
  const https = createServer({ cert, key }, reply);
  https.listen(0, "127.0.0.1");
  await once(https, "listening");
  cleanup.push(() => {
    https.closeAllConnections();
    return new Promise<void>((resolve) => {
      https.close(() => {
        resolve();
      });
    });
  });
  const address = https.address();
  if (address === null || typeof address === "string") throw new Error("Missing fixture address");
  const requests: { host: string; path: string; tls: boolean | undefined }[] = [];
  const client = new ForgeHttps((url, options, callback) => {
    requests.push({
      host: new URL(String(url)).hostname,
      path: new URL(String(url)).pathname,
      tls: options.rejectUnauthorized,
    });
    return request(
      `https://127.0.0.1:${String(address.port)}${url.pathname}${url.search}`,
      {
        ...options,
        ca: cert,
      },
      callback,
    );
  });
  cleanup.push(() => {
    client.clear();
  });
  return { client, requests };
}

it.each([
  ["github.com", "api.github.com", "/graphql", "/apps/ci"],
  ["enterprise.example", "enterprise.example", "/api/graphql", "/api/v3/apps/ci"],
  ["tenant-42.ghe.com", "api.tenant-42.ghe.com", "/graphql", "/apps/ci"],
])("uses the GraphQL and REST API endpoints for %s", async (host, apiHost, graphql, rest) => {
  const { client, requests } = await server((_req, res) => {
    res.end("{}");
  });
  const signal = new AbortController().signal;
  await client.read(host, secret, "graphql", "{}", signal, vi.fn());
  await client.read(host, secret, "apps/ci", undefined, signal, vi.fn());
  expect(requests).toEqual([
    { host: apiHost, path: graphql, tls: true },
    { host: apiHost, path: rest, tls: true },
  ]);
});

it.each([
  "ghe.com",
  "api.tenant.ghe.com",
  "tenant-.ghe.com",
  "bad_label.ghe.com",
  `${"a".repeat(64)}.ghe.com`,
])("refuses %s before sending a native request", async (host) => {
  const send = vi.fn();
  const client = new ForgeHttps(send);
  await expect(
    client.read(host, secret, "graphql", "{}", new AbortController().signal, vi.fn()),
  ).rejects.toThrow("Forge unavailable");
  expect(send).not.toHaveBeenCalled();
});

it("reuses verified REST results on 304 and keeps GraphQL POST unconditional", async () => {
  const seen: [string | undefined, string | undefined, string | undefined][] = [];
  const { client, requests } = await server((req, res) => {
    seen.push([req.method, req.headers["if-none-match"], req.headers.authorization]);
    if (req.headers["if-none-match"] === '"fixture"') res.writeHead(304).end();
    else res.writeHead(200, { ETag: '"fixture"' }).end('{"id":5,"slug":"ci"}');
  });
  const onStatus = vi.fn();
  const signal = new AbortController().signal;
  for (const path of ["apps/ci", "apps/ci", "graphql", "graphql"] as const) {
    const answer = await client.read(
      "enterprise.example",
      secret,
      path,
      path === "graphql" ? "{}" : undefined,
      signal,
      onStatus,
    );
    expect(answer).toEqual({ code: 0, stdout: '{"id":5,"slug":"ci"}', stderr: "" });
  }
  expect(seen).toEqual([
    ["GET", undefined, `Bearer ${secret}`],
    ["GET", '"fixture"', `Bearer ${secret}`],
    ["POST", undefined, `Bearer ${secret}`],
    ["POST", undefined, `Bearer ${secret}`],
  ]);
  expect(requests).toEqual([
    { host: "enterprise.example", path: "/api/v3/apps/ci", tls: true },
    { host: "enterprise.example", path: "/api/v3/apps/ci", tls: true },
    { host: "enterprise.example", path: "/api/graphql", tls: true },
    { host: "enterprise.example", path: "/api/graphql", tls: true },
  ]);
});

it("refuses redirects, alternate hosts, invalid paths, oversized bodies and reflected credentials", async () => {
  let answer: (res: ServerResponse) => void = (res) => {
    res.writeHead(302, { Location: "https://other.invalid/redirect" }).end(secret);
  };
  const { client, requests } = await server((_req, res) => {
    answer(res);
  });
  const read = (target = host, path: "graphql" | `apps/${string}` = "graphql") =>
    client.read(target, secret, path, "{}", new AbortController().signal, vi.fn());
  await expect(read()).rejects.toThrow("Forge unavailable");
  expect(requests).toEqual([{ host: "api.github.com", path: "/graphql", tls: true }]);
  await expect(read("foo.example@redirect.invalid")).rejects.toThrow("Forge unavailable");
  await expect(read(host, "apps/../whatever")).rejects.toThrow("Forge unavailable");
  answer = (res) => {
    res.end("x".repeat(FORGE_OUTPUT_LIMIT + 1));
  };
  await expect(read()).rejects.toThrow("Forge output too large");
  answer = (res) => {
    res.end('{"title":"\\u0066' + secret.slice(1) + '"}');
  };
  await expect(read()).rejects.toThrow("Forge unavailable");
  answer = (res) => {
    res.end("<html>");
  };
  await expect(read()).rejects.toThrow("Forge unavailable");
});

it("bounds slow responses and normalizes authentication and rate-limit failures", async () => {
  let answer: (res: ServerResponse) => void = (res) => {
    res.writeHead(401).end(secret);
  };
  const { client } = await server((_req, res) => {
    answer(res);
  });
  const onStatus = vi.fn<(status: number, until: number) => void>();
  const read = (signal = new AbortController().signal) =>
    client.read(host, secret, "graphql", "{}", signal, onStatus);
  await expect(read()).rejects.toMatchObject({
    state: "unauthenticated",
    message: "Forge unauthenticated",
  });
  expect(onStatus).toHaveBeenLastCalledWith(401, 0);
  answer = (res) => {
    res.writeHead(403).end(`Secondary rate limit: ${secret}`);
  };
  await expect(read()).rejects.toMatchObject({
    state: "unauthenticated",
    message: "Forge unauthenticated",
  });
  expect(onStatus.mock.lastCall?.[1]).toBeGreaterThan(Date.now() + 59000);
  answer = (res) => {
    res.writeHead(403).end(secret);
  };
  await expect(read()).rejects.toMatchObject({ state: "unauthenticated" });
  expect(onStatus).toHaveBeenLastCalledWith(403, 0);
  answer = (res) => {
    res.writeHead(429, { "Retry-After": "180" }).end(secret);
  };
  await expect(read()).rejects.toThrow("Forge unavailable");
  expect(onStatus.mock.lastCall?.[1]).toBeGreaterThan(Date.now() + 179000);
  const reset = Math.floor(Date.now() / 1000) + 250;
  answer = (res) => {
    res
      .writeHead(403, { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": String(reset) })
      .end(secret);
  };
  await expect(read()).rejects.toMatchObject({ state: "unauthenticated" });
  expect(onStatus).toHaveBeenLastCalledWith(403, reset * 1000);
  answer = (res) => {
    res.writeHead(429, { "Retry-After": new Date(reset * 1000).toUTCString() }).end();
  };
  await expect(read()).rejects.toThrow("Forge unavailable");
  expect(onStatus).toHaveBeenLastCalledWith(429, reset * 1000);
  answer = (res) => {
    res.writeHead(200).write('{"partial":');
  };
  await expect(read(AbortSignal.timeout(100))).rejects.toThrow(/Forge (cancelled|unavailable)/u);
  const controller = new AbortController();
  controller.abort();
  await expect(read(controller.signal)).rejects.toThrow("Forge cancelled");
  expect(JSON.stringify(onStatus.mock.calls)).not.toContain(secret);
});

it("enforces the total deadline without response headers", async () => {
  const arrived = Promise.withResolvers<undefined>();
  const { client } = await server(() => {
    arrived.resolve(undefined);
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const read = client.read(host, secret, "graphql", "{}", new AbortController().signal, vi.fn());
    const result = expect(read).rejects.toMatchObject({ state: "timeout" });
    await arrived.promise;
    await vi.advanceTimersByTimeAsync(10000);
    await result;
  } finally {
    vi.useRealTimers();
  }
});

it("handles GraphQL rate errors, uncacheable ETags and oversized forbidden responses", async () => {
  let response = (res: ServerResponse) => {
    res.end(JSON.stringify({ errors: [{ type: "RATE_LIMITED", message: secret }] }));
  };
  const { client } = await server((_req, res) => {
    response(res);
  });
  const statuses = vi.fn<(status: number, until: number) => void>();
  const signal = new AbortController().signal;
  const graph = () => client.read(host, secret, "graphql", "{}", signal, statuses);
  await expect(graph()).rejects.toThrow("Forge unavailable");
  expect(statuses.mock.lastCall?.[1]).toBeGreaterThan(Date.now() + 59000);
  response = (res) => {
    res
      .writeHead(200, { "Retry-After": "120" })
      .end('{"errors":[{"message":"secondary rate limit"}]}');
  };
  await expect(graph()).rejects.toThrow("Forge unavailable");
  expect(statuses.mock.lastCall?.[1]).toBeGreaterThan(Date.now() + 119000);
  response = (res) => {
    res.writeHead(403).end("x".repeat(FORGE_OUTPUT_LIMIT + 1));
  };
  await expect(graph()).rejects.toMatchObject({ state: "unauthenticated" });
  const app = () => client.read(host, secret, "apps/ci", undefined, signal, statuses);
  response = (res) => {
    res.writeHead(200, { ETag: `"${secret}"` }).end('{"id":5}');
  };
  expect(await app()).toEqual({ code: 0, stdout: '{"id":5}', stderr: "" });
  response = (res) => {
    res.writeHead(304).end();
  };
  await expect(app()).rejects.toThrow("Forge unavailable");
});

const rows = {
  data: {
    repository: {
      defaultBranchRef: { name: "main" },
      p0: {
        nodes: [
          {
            number: 4,
            title: "Feature A",
            headRefName: "feature/a",
            headRefOid: head,
            state: "OPEN",
            isCrossRepository: false,
            headRepository: { nameWithOwner: "o/r" },
          },
        ],
        pageInfo: { hasNextPage: false },
      },
      p1: {
        number: 5,
        title: "Feature B",
        headRefName: "feature/b",
        headRefOid: head,
        state: "OPEN",
        isCrossRepository: false,
        headRepository: { nameWithOwner: "o/r" },
        mergeable: "MERGEABLE",
        foomTestMergeCommit: null,
        foomRequiredCheckPolicy: { branchProtectionRule: null, refUpdateRule: null },
        commits: { nodes: [{ commit: { oid: head, statusCheckRollup: null } }] },
      },
    },
  },
};
const matches = [{ branch: "feature/a" }, { branch: "feature/b", number: 5 }];

async function fixture(Runtime = ForgeRuntime) {
  const root = await mkdtemp(join(tmpdir(), "foom-gh-fixture-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const calls = join(root, "calls");
  await writeFile(
    join(root, "gh"),
    `#!/bin/sh
if test "$1" = api; then
  printf '%s\\n' "$1 $2" >> "$FIXTURE_CALLS"
else
  printf '%s\\n' "$*" >> "$FIXTURE_CALLS"
fi
case "$*" in
  "auth token --hostname github.com")
    test -z "$GH_TOKEN$GITHUB_TOKEN$GH_ENTERPRISE_TOKEN$GITHUB_ENTERPRISE_TOKEN$GH_DEBUG" || exit 9
    test -z "$FIXTURE_DENY_TOKEN" || exit 8
    printf '%s%s\\n' 'fixture_' '${"x".repeat(30)}'
    ;;
  "auth status "*) ;;
  "api graphql "*) printf '%s' "$FIXTURE_ROWS" ;;
  *) exit 9 ;;
esac
`,
    { mode: 0o700 },
  );
  const { client, requests } = await server((req, res) => {
    const status = behavior.status;
    if (req.url === "/apps/ci") {
      res.writeHead(200, { ETag: '"ci"' }).end('{"id":43,"slug":"ci"}');
      return;
    }
    if (behavior.draft && req.method === "GET") {
      const prefix = "/repos/scott-r-lindsey/foom/actions";
      if (
        req.url ===
        `${prefix}/workflows/ci.yml/runs?event=pull_request&head_sha=${head}&per_page=100`
      ) {
        res.end(
          JSON.stringify({
            total_count: 1,
            workflow_runs: [
              {
                id: 439,
                run_number: 15,
                run_attempt: 2,
                head_sha: head,
                event: "pull_request",
                status: "completed",
                pull_requests: [{ number: 5 }],
              },
            ],
          }),
        );
      } else if (req.url === `${prefix}/runs/439/attempts/2/jobs?per_page=100`) {
        res.end(
          JSON.stringify({
            total_count: 1,
            jobs: [
              {
                name: "Draft quality gate",
                run_id: 439,
                run_attempt: 2,
                head_sha: head,
                status: "completed",
                conclusion: "success",
              },
            ],
          }),
        );
      } else if (req.url === `${prefix}/runs/439`) {
        res.end(JSON.stringify({ id: 439, run_attempt: 2, head_sha: head, status: "completed" }));
      } else res.writeHead(404).end();
      return;
    }
    const fragments: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      fragments.push(chunk);
    });
    req.on("end", () => {
      const decoded: unknown = JSON.parse(Buffer.concat(fragments).toString("utf8"));
      queries.push(decoded);
      const authorization = req.headers.authorization === `Bearer ${secret}`;
      if (behavior.overflow) res.end("x".repeat(FORGE_OUTPUT_LIMIT + 1));
      else if (behavior.slow) {
        res.writeHead(200).write('{"data":');
      } else if (status === 429) res.writeHead(status, { "Retry-After": "2" }).end(secret);
      else if (status !== 200 || !authorization)
        res.writeHead(authorization ? status : 401).end(secret);
      else {
        const query = forgeValue(decoded, ["query"]);
        const repository = structuredClone(rows.data.repository);
        const bound = behavior.pinned
          ? {
              ...repository.p1,
              foomRequiredCheckPolicy: {
                branchProtectionRule: null,
                refUpdateRule: null,
                rules: {
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    {
                      type: "REQUIRED_STATUS_CHECKS",
                      parameters: {
                        requiredStatusChecks: [{ context: "build", integrationId: 43 }],
                      },
                    },
                  ],
                },
              },
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: head,
                      statusCheckRollup: {
                        contexts: {
                          pageInfo: { hasNextPage: false },
                          nodes: [
                            {
                              __typename: "StatusContext",
                              context: "build",
                              state: "SUCCESS",
                              isRequired: false,
                              creator: { __typename: "Bot", id: "fixture-ci", login: "ci[bot]" },
                            },
                          ],
                        },
                      },
                    },
                  },
                ],
              },
            }
          : repository.p1;
        if (behavior.reflectTitle) bound.title = reflectedTitle;
        if (behavior.draft) {
          Object.assign(bound, {
            foomIsDraft: true,
            headRepository: { nameWithOwner: "scott-r-lindsey/foom" },
            foomRequiredCheckPolicy: {
              branchProtectionRule: {
                requiresStatusChecks: true,
                requiredStatusChecks: [
                  { context: "Quality gate", app: { databaseId: 15368, slug: "github-actions" } },
                ],
              },
              refUpdateRule: null,
              rules: { nodes: [], pageInfo: { hasNextPage: false } },
            },
          });
        }
        if (behavior.exhausted) res.setHeader("X-RateLimit-Remaining", "0");
        res.end(
          JSON.stringify({
            data: {
              repository:
                typeof query === "string" && !query.includes("p1:")
                  ? { ...repository, p0: bound }
                  : { ...repository, p1: bound },
            },
          }),
        );
      }
    });
  });
  const queries: unknown[] = [];
  const behavior = {
    status: 200,
    slow: false,
    overflow: false,
    pinned: false,
    exhausted: false,
    draft: false,
    reflectTitle: false,
  };
  const current: Pick<Settings, "forges" | "forgeHosts" | "githubTransports"> = {
    forges: { github: true },
    forgeHosts: { [host]: "github" },
    githubTransports: { [host]: "native" },
  };
  const environment: NodeJS.ProcessEnv = {
    FIXTURE_CALLS: calls,
    FIXTURE_ROWS: JSON.stringify(rows),
    GH_TOKEN: "unexpected",
    GITHUB_TOKEN: "unexpected",
    GH_DEBUG: "api",
  };
  const runtime = new Runtime(
    () => current,
    () => Promise.resolve(root),
    { environment, timeoutMs: 1500 },
    client,
  );
  cleanup.push(() => runtime.close());
  const validate = vi
    .fn<(branches?: readonly string[]) => Promise<void>>()
    .mockResolvedValue(undefined);
  const provider = (remoteCheckout = false, tracking = false) =>
    runtime.provider(behavior.draft ? "https://github.com/scott-r-lindsey/foom" : repo, () =>
      Promise.resolve({ identity: "fixture", validate, remoteCheckout, tracking }),
    );
  const callList = async () => (await readFile(calls, "utf8")).trim().split("\n");
  return {
    runtime,
    provider,
    callList,
    queries,
    requests,
    behavior,
    current,
    environment,
    validate,
  };
}

it.skipIf(process.platform === "win32")(
  "blocks GitHub Auto fallback after reflection and rejects later CLI reflections",
  async () => {
    const f = await fixture();
    f.current.githubTransports = {};
    f.behavior.reflectTitle = true;
    const provider = await f.provider();
    expect(await provider?.batch?.(matches)).toBeUndefined();
    expect(f.queries).toHaveLength(1);
    expect(await f.callList()).toEqual(["auth token --hostname github.com"]);

    f.behavior.status = 502;
    const reflectedRows = structuredClone(rows);
    reflectedRows.data.repository.p1.title = reflectedTitle;
    f.environment["FIXTURE_ROWS"] = JSON.stringify(reflectedRows);
    expect(await provider?.batch?.(matches)).toBeUndefined();
    expect(await f.callList()).toEqual([
      "auth token --hostname github.com",
      "auth status --hostname github.com",
      "api graphql",
    ]);

    f.environment["FIXTURE_ROWS"] = JSON.stringify(rows);
    expect((await provider?.batch?.(matches))?.size).toBe(2);
  },
);

it.skipIf(process.platform === "win32")(
  "borrows the fixture CLI login once and publishes validated batched observations",
  async () => {
    const f = await fixture();
    const provider = await f.provider();
    const sampled = await provider?.batch?.(matches);
    expect([...(sampled ?? [])].map(([branch, pr]) => [branch, pr.number, pr.headSha])).toEqual([
      ["feature/a", 4, head],
      ["feature/b", 5, head],
    ]);
    expect(await provider?.batch?.(matches)).toEqual(sampled);
    expect(await f.callList()).toEqual(["auth token --hostname github.com"]);
    expect(f.queries).toHaveLength(2);
    expect(f.queries[0]).toMatchObject({ variables: { owner: "o", name: "r", b0: "feature/a" } });
    expect(forgeValue(f.queries[0], ["query"])).toMatch(
      /p0:.*pullRequests[\s\S]*p1:.*pullRequest/u,
    );
    expect(f.validate.mock.calls).toEqual(
      Array.from({ length: 5 }, () => [["feature/a", "feature/b"]]),
    );
    const subject = await f.provider(false, true);
    expect(await subject?.lookupNumber?.(5)).toMatchObject({ number: 5, headSha: head });
    expect(await subject?.lookupNumber?.(-1)).toBeUndefined();
    expect(await f.callList()).toEqual(["auth token --hostname github.com"]);
    expect(
      JSON.stringify([sampled && [...sampled], f.queries, f.requests, await f.callList()]),
    ).not.toContain(secret);
  },
);

it.skipIf(process.platform === "win32")(
  "discards credentials on auth rejection, Settings updates and sleep, and cancels a locked read",
  async () => {
    const f = await fixture();
    let provider = await f.provider();
    expect(await provider?.batch?.(matches)).toBeDefined();
    for (const status of [401, 403]) {
      f.behavior.status = status;
      expect(await provider?.batch?.(matches)).toBeUndefined();
      f.behavior.status = 200;
      expect(await provider?.batch?.(matches)).toBeDefined();
    }
    f.runtime.pause("sleep", true);
    expect(await provider?.batch?.(matches)).toBeUndefined();
    f.runtime.pause("sleep", false);
    expect(await provider?.batch?.(matches)).toBeDefined();
    f.current.githubTransports = { [host]: "auto" };
    f.runtime.configure();
    expect(await provider?.batch?.(matches)).toBeUndefined();
    provider = await f.provider();
    f.behavior.slow = true;
    const pending = provider?.batch?.(matches);
    await vi.waitFor(() => {
      expect(f.queries).toHaveLength(7);
    });
    f.runtime.pause("lock", true);
    f.runtime.pause("lock", false);
    expect(await pending).toBeUndefined();
    expect(await f.callList()).toEqual(
      Array.from({ length: 5 }, () => "auth token --hostname github.com"),
    );
  },
);

it.skipIf(process.platform === "win32")(
  "keeps CLI paths available without bypassing Retry-After",
  async () => {
    const f = await fixture();
    f.current.githubTransports = { [host]: "auto" };
    f.behavior.status = 503;
    const auto = await f.provider();
    expect(await auto?.batch?.(matches)).toBeDefined();
    expect(await f.callList()).toEqual([
      "auth token --hostname github.com",
      expect.stringMatching(/^auth status/u),
      expect.stringMatching(/^api graphql/u),
    ]);
    f.behavior.status = 429;
    expect(await auto?.batch?.(matches)).toBeUndefined();
    expect(await auto?.batch?.(matches)).toBeUndefined();
    expect(f.requests).toHaveLength(2);
    expect(await f.callList()).toHaveLength(3);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 2100);
    f.behavior.status = 200;
    expect(await auto?.batch?.(matches)).toBeDefined();
    clock.mockRestore();
    f.current.githubTransports = { [host]: "native" };
    expect(await (await f.provider(true))?.batch?.(matches)).toBeDefined();
    f.current.githubTransports = { [host]: "cli" };
    expect(await (await f.provider())?.batch?.(matches)).toBeDefined();
    expect(f.requests).toHaveLength(3);
    expect(await f.callList()).toHaveLength(7);
  },
);

it.skipIf(process.platform === "win32")(
  "falls back after a missing login only in Auto",
  async () => {
    const f = await fixture();
    f.environment["FIXTURE_DENY_TOKEN"] = "1";
    expect(await (await f.provider())?.batch?.(matches)).toBeUndefined();
    f.current.githubTransports = { [host]: "auto" };
    expect(await (await f.provider())?.batch?.(matches)).toBeDefined();
    expect(f.requests).toHaveLength(0);
    expect(await f.callList()).toHaveLength(4);
  },
);

it.skipIf(process.platform === "win32")(
  "checks GitHub App identity with HTTPS and stops it at the host rate limit",
  async () => {
    const f = await fixture();
    f.behavior.pinned = true;
    f.behavior.exhausted = true;
    const provider = await f.provider();
    expect((await provider?.batch?.(matches))?.get("feature/b")?.requiredChecks).not.toBe(
      "success",
    );
    expect(f.requests.map(({ path }) => path)).toEqual(["/graphql"]);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61000);
    f.runtime.pause("sleep", true);
    f.runtime.pause("sleep", false);
    f.behavior.exhausted = false;
    expect((await provider?.batch?.(matches))?.get("feature/b")?.requiredChecks).toBe("success");
    expect((await provider?.batch?.(matches))?.get("feature/b")?.requiredChecks).toBe("success");
    expect(f.requests.map(({ path }) => path)).toEqual([
      "/graphql",
      "/graphql",
      "/apps/ci",
      "/graphql",
    ]);
  },
);

it.skipIf(process.platform === "win32")(
  "uses bounded native GETs to identify the current Foom draft gate",
  async () => {
    const f = await fixture();
    f.behavior.draft = true;
    const provider = await f.provider();
    const result = await provider?.batch?.([{ branch: "feature/b", number: 5 }]);
    expect(result?.get("feature/b")?.requiredChecks).toBe("success");
    expect(f.requests.map(({ path }) => path)).toEqual([
      "/graphql",
      "/repos/scott-r-lindsey/foom/actions/workflows/ci.yml/runs",
      "/repos/scott-r-lindsey/foom/actions/runs/439/attempts/2/jobs",
      "/repos/scott-r-lindsey/foom/actions/runs/439",
    ]);
    expect(await f.callList()).toEqual(["auth token --hostname github.com"]);
  },
);

it.skipIf(process.platform === "win32")(
  "propagates native overflow and retires results when the checkout context changes",
  async () => {
    const f = await fixture();
    const provider = await f.provider();
    f.validate.mockRejectedValueOnce(new Error("Not registered"));
    expect(await provider?.batch?.(matches)).toBeUndefined();
    expect(f.requests).toHaveLength(0);
    f.validate.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Retired"));
    expect(await provider?.batch?.(matches)).toBeUndefined();
    expect(f.requests).toHaveLength(0);
    f.validate.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Retired"));
    expect(await provider?.batch?.(matches)).toBeUndefined();
    expect(f.requests).toHaveLength(1);
    f.behavior.overflow = true;
    await expect(provider?.batch?.(matches)).rejects.toThrow("Forge output too large");
  },
);

it.skipIf(process.platform === "win32")(
  "does not send or publish a sample whose validation overlaps a power transition",
  async () => {
    const f = await fixture();
    const provider = await f.provider();
    const transition = () => {
      f.runtime.pause("sleep", true);
      f.runtime.pause("sleep", false);
      return Promise.resolve();
    };
    f.validate.mockImplementationOnce(transition);
    expect(await provider?.batch?.(matches)).toBeUndefined();
    expect(f.requests).toHaveLength(0);
    f.validate
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(transition);
    expect(await provider?.batch?.(matches)).toBeUndefined();
    expect(f.requests).toHaveLength(1);
  },
);

it.skipIf(process.platform === "win32")(
  "measures CLI and native main-thread CPU per repository poll with the #1426 counters",
  async () => {
    vi.resetModules();
    vi.stubEnv("FOOM_DEBUG_SPAWNS", "1");
    cleanup.push(() => {
      vi.unstubAllEnvs();
    });
    const [{ ForgeRuntime: Runtime }, { spawnCounts }] = await Promise.all([
      import("../../../../src/main/control/forge-runtime"),
      import("../../../../src/main/process-spawns"),
    ]);
    const f = await fixture(Runtime);
    const cycles = 30;
    const results = [];
    for (const mode of ["cli", "native"] as const) {
      f.current.githubTransports = { [host]: mode };
      const beforehand = spawnCounts()["forge"] ?? 0;
      const timings = [];
      for (let i = 0; i < cycles; i++) {
        const cpu = process.threadCpuUsage();
        const provider = await f.provider();
        expect(await provider?.batch?.(matches)).toBeDefined();
        const measured = process.threadCpuUsage(cpu);
        timings.push((measured.user + measured.system) / 1000);
      }
      timings.sort((left, right) => left - right);
      results.push({
        mode,
        cycles,
        ghStarts: (spawnCounts()["forge"] ?? 0) - beforehand,
        mainThreadMsMedian: timings[Math.floor(cycles / 2)],
        mainThreadMsMean: timings.reduce((total, sample) => total + sample, 0) / cycles,
      });
    }
    expect(results.map(({ ghStarts }) => ghStarts)).toEqual([60, 1]);
    console.info(JSON.stringify(results));
  },
);

const gitlabHost = "gitlab.fixture.example";
const gitlabProject = "group/subgroup/project";
const gitlabPath = "projects/group%2Fsubgroup%2Fproject/merge_requests/7";

it("uses GitLab's exact HTTPS endpoints and revalidates REST ETags", async () => {
  const seen: unknown[] = [];
  const { client, requests } = await server((req, res) => {
    seen.push([req.method, req.headers["if-none-match"], req.headers.authorization]);
    if (req.headers["if-none-match"] === '"mr"') res.writeHead(304).end();
    else res.writeHead(200, { ETag: '"mr"' }).end('{"iid":7}');
  });
  const signal = new AbortController().signal;
  for (const [host, path, payload] of [
    [gitlabHost, gitlabPath, undefined],
    [gitlabHost, gitlabPath, undefined],
    ["gitlab.com", "graphql", "{}"],
    ["gitlab.com", "graphql", "{}"],
  ] as const) {
    expect(await client.read(host, secret, path, payload, signal, vi.fn(), "gitlab")).toEqual({
      code: 0,
      stdout: '{"iid":7}',
      stderr: "",
    });
  }
  expect(requests).toEqual([
    { host: gitlabHost, path: `/api/v4/${gitlabPath}`, tls: true },
    { host: gitlabHost, path: `/api/v4/${gitlabPath}`, tls: true },
    { host: "gitlab.com", path: "/api/graphql", tls: true },
    { host: "gitlab.com", path: "/api/graphql", tls: true },
  ]);
  expect(seen).toEqual([
    ["GET", undefined, `Bearer ${secret}`],
    ["GET", '"mr"', `Bearer ${secret}`],
    ["POST", undefined, `Bearer ${secret}`],
    ["POST", undefined, `Bearer ${secret}`],
  ]);
  for (const [host, path, payload] of [
    ["127.1", "graphql", "{}"],
    [gitlabHost, "graphql", undefined],
    [gitlabHost, gitlabPath, "{}"],
    [gitlabHost, "projects/%2E%2E%2Fescape/merge_requests/7", undefined],
    [gitlabHost, "projects/%xx/merge_requests/7", undefined],
  ] as const)
    await expect(
      client.read(host, secret, path, payload, signal, vi.fn(), "gitlab"),
    ).rejects.toThrow("Forge unavailable");
  expect(requests).toHaveLength(4);
});

it("bounds GitLab reads and refuses redirects, invalid credentials and reflected tokens", async () => {
  let reply: (res: ServerResponse) => void = (res) => {
    res.writeHead(302, { Location: "https://unassigned.invalid/api/graphql" }).end();
  };
  const { client, requests } = await server((_req, res) => {
    reply(res);
  });
  const onStatus = vi.fn();
  const read = (signal = new AbortController().signal) =>
    client.read(gitlabHost, secret, "graphql", "{}", signal, onStatus, "gitlab");
  await expect(read()).rejects.toThrow("Forge unavailable");
  expect(requests).toHaveLength(1);
  for (const status of [401, 403]) {
    reply = (res) => {
      res.writeHead(status).end(secret);
    };
    await expect(read()).rejects.toThrow("Forge unauthenticated");
    expect(onStatus).toHaveBeenLastCalledWith(status, 0);
  }
  reply = (res) => {
    res.end(`{"data":"\\u0066${secret.slice(1)}"}`);
  };
  await expect(read()).rejects.toThrow("Forge unavailable");
  reply = (res) => {
    res.end("x".repeat(FORGE_OUTPUT_LIMIT + 1));
  };
  await expect(read()).rejects.toThrow(ForgeOutputLimitError);
  const reset = Math.ceil(Date.now() / 1000) + 120;
  reply = (res) => {
    res.writeHead(429, { "RateLimit-Remaining": 0, "RateLimit-Reset": reset }).end(secret);
  };
  await expect(read()).rejects.toThrow("Forge unavailable");
  expect(onStatus).toHaveBeenLastCalledWith(429, reset * 1000);
  reply = (res) => {
    res.writeHead(200).write("{");
  };
  await expect(read(AbortSignal.timeout(250))).rejects.toThrow(/Forge (?:cancelled|unavailable)/u);
});

async function gitlabFixture(overrides: NodeJS.ProcessEnv = {}) {
  const root = await mkdtemp(join(tmpdir(), "foom-native-gitlab-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const calls = join(root, "calls");
  const checkout = join(root, "checkout");
  await mkdir(join(checkout, ".git"), { recursive: true });
  const selectedConfig = join(root, "config-selected");
  const xdgHome = join(root, "xdg");
  const legacy = join(root, ".config", "glab-cli", "config.yml");
  const xdg = join(xdgHome, "glab-cli", "config.yml");
  const configDir = join(root, "glab-selected");
  const configFile = join(configDir, "config.yml");
  const defaultConfig = join(root, "config.yml");
  const nextConfig = join(root, "next-config.yml");
  const refreshedConfig = join(root, "refreshed-config.yml");
  const racingConfig = join(root, "racing-config.yml");
  const configure = async (source: string) => {
    await writeFile(nextConfig, source, { mode: 0o600 });
    await rename(nextConfig, configFile);
  };
  const hostConfig = (token: string, oauth = "") =>
    `hosts:\n  ${gitlabHost}:\n    token: ${token}\n${oauth}`;
  const renewedToken = "renewed_" + "z".repeat(30);
  await mkdir(configDir);
  await configure(hostConfig(secret));
  await writeFile(defaultConfig, hostConfig("default_" + "w".repeat(30)), { mode: 0o600 });
  await writeFile(
    join(root, "glab"),
    `#!/bin/sh
if [ "$2" = graphql ]; then
  printf 'api graphql\\n' >> "$FIXTURE_CALLS"
else
  printf '%s\\n' "$*" >> "$FIXTURE_CALLS"
fi
case "$*" in
  "config path")
    [ -z "$GITLAB_TOKEN$OAUTH_TOKEN$GITLAB_API_HOST$GITLAB_HOST$GL_HOST" ] || exit 9
    [ "$GLAB_SEND_TELEMETRY:$GLAB_CHECK_UPDATE:$GLAB_NO_PROMPT" = "0:0:1" ] || exit 9
    if [ -f "$FIXTURE_RACE" ]; then
      /bin/mv "$FIXTURE_RACE" "$GLAB_CONFIG_DIR/config.yml" || exit 8
    fi
    if [ -f "$FIXTURE_SELECTED" ]; then
      read -r config < "$FIXTURE_SELECTED"
      printf '%s\\n' "$config"
    else
      printf '%s\\n' "\${GLAB_CONFIG_DIR:-$FIXTURE_ROOT}/config.yml"
    fi
    ;;
  "config get token --host ${gitlabHost}")
    # The old first read would return the top-level token. Rotate it before
    # the old second read to simulate a concurrent glab configuration write.
    printf '%s\\n' '${secret}'
    /bin/mv "$FIXTURE_RACE" "$GLAB_CONFIG_DIR/config.yml" || exit 8
    ;;
  "config get token --global") printf '%s\\n' '${renewedToken}' ;;
  "auth status --hostname ${gitlabHost}")
    if [ -f "$FIXTURE_REFRESH" ]; then
      /bin/mv "$FIXTURE_REFRESH" "$GLAB_CONFIG_DIR/config.yml" || exit 8
    fi
    exit 0
    ;;
  "api graphql "*) printf '%s' "$FIXTURE_ROWS" ;;
  *) exit 8 ;;
esac
`,
    { mode: 0o755 },
  );

  const id = "gid://gitlab/Project/12";
  const project = { id, fullPath: gitlabProject };
  const row = {
    iid: "7",
    title: "Fixture",
    sourceBranch: "feature/a",
    diffHeadSha: head,
    state: "opened",
    mergeable: true,
    sourceProject: project,
    targetProject: project,
    headPipeline: { sha: head, status: "SUCCESS" },
  };
  const rows = {
    data: {
      project: {
        id,
        repository: { rootRef: "main" },
        p0: { pageInfo: { hasNextPage: false }, nodes: [row] },
        p1: { ...row, iid: "8", sourceBranch: "feature/b" },
      },
    },
  };
  const rest = {
    iid: 7,
    title: row.title,
    web_url: `https://${gitlabHost}/${gitlabProject}/-/merge_requests/7`,
    source_branch: row.sourceBranch,
    sha: head,
    state: row.state,
    source_project_id: 12,
    target_project_id: 12,
    project_id: 12,
    head_pipeline: { sha: head, status: "success" },
  };
  const behavior = {
    status: 200,
    remaining: false,
    slow: false,
    closed: false,
    reflectTitle: false,
  };
  const requests: unknown[] = [];
  const authorization: (string | undefined)[] = [];
  const { client } = await server((req, res) => {
    authorization.push(req.headers.authorization);
    if (![`Bearer ${secret}`, `Bearer ${renewedToken}`].includes(req.headers.authorization ?? "")) {
      res.writeHead(401).end();
      return;
    }
    if (req.method === "GET") {
      requests.push({ path: req.url, etag: req.headers["if-none-match"] });
      if (req.headers["if-none-match"] === '"mr"') res.writeHead(304).end();
      else res.writeHead(200, { ETag: '"mr"' }).end(JSON.stringify(rest));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on("end", () => {
      const query: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push(query);
      if (behavior.remaining) res.setHeader("RateLimit-Remaining", "0");
      res.writeHead(behavior.status);
      if (behavior.slow) res.write("{");
      else if (behavior.closed || behavior.reflectTitle)
        res.end(
          JSON.stringify({
            data: {
              project: {
                ...rows.data.project,
                ...(behavior.closed ? { p0: { ...row, state: "closed" } } : {}),
                ...(behavior.reflectTitle
                  ? { p1: { ...rows.data.project.p1, title: reflectedTitle } }
                  : {}),
              },
            },
          }),
        );
      else res.end(JSON.stringify(rows));
    });
  });
  const settings: Pick<Settings, "forges" | "forgeHosts" | "gitlabTransports"> = {
    forges: { gitlab: true },
    forgeHosts: { [gitlabHost]: "gitlab" },
    gitlabTransports: {},
  };
  const environment = {
    FIXTURE_CALLS: calls,
    GLAB_CONFIG_DIR: configDir,
    HOME: root,
    XDG_CONFIG_HOME: xdgHome,
    XDG_CONFIG_DIRS: join(root, "system-xdg"),
    FIXTURE_ROOT: root,
    FIXTURE_SELECTED: selectedConfig,
    FIXTURE_REFRESH: refreshedConfig,
    FIXTURE_RACE: racingConfig,
    FIXTURE_ROWS: JSON.stringify(rows),
    ...overrides,
  };
  const runtime = new ForgeRuntime(
    () => settings,
    () => Promise.resolve(root),
    { environment, timeoutMs: 1500 },
    client,
  );
  cleanup.push(() => runtime.close());
  const provider = (remoteCheckout = false, validate = () => Promise.resolve()) =>
    runtime.provider(`https://${gitlabHost}/${gitlabProject}.git`, () =>
      Promise.resolve({
        identity: "fixture",
        tracking: true,
        remoteCheckout,
        checkouts: [checkout],
        validate,
      }),
    );
  const callList = async () =>
    (await readFile(calls, "utf8"))
      .trim()
      .split("\n")
      .map((line) => line.trimEnd());
  const matches = [{ branch: "feature/a" }, { branch: "feature/b", number: 8 }];
  return {
    runtime,
    provider,
    settings,
    matches,
    requests,
    behavior,
    callList,
    configure,
    authorization,
    root,
    hostConfig,
    refreshedConfig,
    renewedToken,
    configFile,
    racingConfig,
    checkout,
    selectedConfig,
    legacy,
    xdg,
    environment,
    setCliTitle(title: string) {
      const output = structuredClone(rows);
      output.data.project.p1.title = title;
      environment.FIXTURE_ROWS = JSON.stringify(output);
    },
  };
}

it("declines native GitLab on Windows before accessing glab configuration", () => {
  expect(gitLabNativeRestriction({}, "win32")).toBe("native-windows");
  expect(gitLabNativeRestriction({}, "linux")).toBeUndefined();
});

it.skipIf(process.platform === "win32")(
  "blocks GitLab Auto fallback after reflection and rejects later CLI reflections",
  async () => {
    const f = await gitlabFixture();
    f.behavior.reflectTitle = true;
    const provider = await f.provider();
    expect(await provider?.batch?.(f.matches)).toBeUndefined();
    expect(f.authorization).toHaveLength(1);
    expect(await f.callList()).toEqual(["config path"]);

    f.behavior.status = 502;
    f.setCliTitle(reflectedTitle);
    expect(await provider?.batch?.(f.matches)).toBeUndefined();
    expect(await f.callList()).toEqual([
      "config path",
      "config path",
      `auth status --hostname ${gitlabHost}`,
      "api graphql",
    ]);

    f.setCliTitle("Fixture");
    expect((await provider?.batch?.(f.matches))?.size).toBe(2);
  },
);

it.skipIf(process.platform === "win32").each([
  ["U+0085", "# ignored by one YAML parser\u0085api_host: other.example\n"],
  ["U+2028", "# ignored by one YAML parser\u2028api_host: other.example\n"],
  ["U+2029", "# ignored by one YAML parser\u2029api_host: other.example\n"],
  ["a UTF-8 BOM", "\ufeff"],
  ["NUL", "# \u0000\n"],
  ["a non-ASCII comment", "# \u00e9\n"],
])("refuses a glab config containing %s before parsing YAML", async (_name, prefix) => {
  const f = await gitlabFixture();
  await f.configure(prefix + f.hostConfig(secret));
  f.settings.gitlabTransports = { [gitlabHost]: "native" };
  expect(await f.runtime.hostStatus(gitlabHost)).toBe("native-routing");
  expect(await (await f.provider())?.batch?.(f.matches)).toBeUndefined();
  expect(f.authorization).toEqual([]);
});

it.each([
  { GITLAB_API_HOST: "split.example" },
  { GITLAB_API_HOST: gitlabHost },
  { GITLAB_HOST: gitlabHost },
  { GITLAB_URI: "" },
  { GLAB_ENABLE_CI_AUTOLOGIN: "false" },
  { CI_SERVER_URL: "https://split.example" },
  { CI_SERVER_PROTOCOL: "https" },
  { CI_SERVER_FQDN: gitlabHost },
  { CI_JOB_TOKEN: "fixture-job-token" },
  { GLAB_API_PROTOCOL: "http" },
  { GITLAB_SUBFOLDER: "gitlab" },
  { GITLAB_TOKEN: "fixture-override" },
  { GITLAB_FUTURE_SETTING: "" },
  { GLAB_FUTURE_SETTING: "" },
  { GLAB_CONFIG_DIR: "relative-dir" },
  { OAUTH2_FUTURE_SETTING: "" },
  { OAUTH_TOKEN: "fixture-override" },
])("refuses native GitLab for ambient glab settings (%j)", (environment) => {
  expect(gitLabNativeRestriction(environment, "linux")).toBe("native-routing");
});

it
  .skipIf(process.platform === "win32")
  .each([
    { GITLAB_API_HOST: "unassigned.invalid" },
    { GLAB_ENABLE_CI_AUTOLOGIN: "true", CI_SERVER_URL: "https://ci.fixture.example" },
    { CI_SERVER_PROTOCOL: "http" },
    { CI_SERVER_FQDN: "ci.fixture.example" },
    { OAUTH2_EXPIRY_DATE: "2000-01-01T00:00:00Z" },
  ])(
  "refuses native requests with glab routing environment and Auto uses glab (%j)",
  async (environment) => {
    const f = await gitlabFixture(environment);
    await f.configure(f.hostConfig(secret, '    oauth2_expiry_date: "2099-01-01T00:00:00Z"\n'));
    const auto = await f.provider();
    expect((await auto?.batch?.(f.matches))?.size).toBe(2);
    expect(await f.callList()).toEqual([`auth status --hostname ${gitlabHost}`, "api graphql"]);
    f.settings.gitlabTransports = { [gitlabHost]: "native" };
    expect(await f.runtime.hostStatus(gitlabHost)).toBe("native-routing");
    expect(await (await f.provider())?.batch?.(f.matches)).toBeUndefined();
    expect(f.authorization).toEqual([]);
  },
);

it.skipIf(process.platform === "win32").each([
  ["an API host scalar in the global map", "editor: 'api_host'\nredirect.example: unused\n", ""],
  [
    "an API host scalar in the host entry",
    "",
    "    user: api_host\n    redirect.example: unused\n",
  ],
  ["an API host scalar in a nested sequence", "", "    other: [[api_host]]\n"],
  ["an inline local map", 'local: { oauth2_expiry_date: "2000-01-01T00:00:00Z" }\n', ""],
  ["a shadowed expiry key", 'editor: oauth2_expiry_date\n"2000-01-01T00:00:00Z": unused\n', ""],
])("refuses a native login with %s", async (_name, global, hostFields) => {
  const f = await gitlabFixture();
  const oauth = 'oauth2_expiry_date: "2099-01-01T00:00:00Z"\n';
  await f.configure(global + oauth + f.hostConfig(secret, hostFields + "    is_oauth2: true\n"));
  f.settings.gitlabTransports = { [gitlabHost]: "native" };
  expect(await f.runtime.hostStatus(gitlabHost)).toBe("native-routing");
  expect(await (await f.provider())?.batch?.(f.matches)).toBeUndefined();
  expect(f.authorization).toEqual([]);
});

it.skipIf(process.platform === "win32")(
  "rereads a warm GitLab config before sending when the file switches API host",
  async () => {
    const f = await gitlabFixture();
    f.settings.gitlabTransports = { [gitlabHost]: "native" };
    const provider = await f.provider();
    expect((await provider?.batch?.(f.matches))?.size).toBe(2);
    await f.configure(f.hostConfig(secret, "    api_host: split.example\n"));
    expect(await provider?.batch?.(f.matches)).toBeUndefined();
    expect(f.authorization).toEqual([`Bearer ${secret}`]);
    expect(await f.callList()).toEqual(["config path", "config path"]);
    expect(await f.runtime.hostStatus(gitlabHost)).toBe("native-routing");
    f.settings.gitlabTransports = {};
    expect((await (await f.provider())?.batch?.(f.matches))?.size).toBe(2);
    expect(f.authorization).toEqual([`Bearer ${secret}`]);
  },
);

it.skipIf(process.platform === "win32").each([
  ["inherited OAuth and expiry", "is_oauth2: true\n", ""],
  ["host OAuth with inherited expiry", "", "    is_oauth2: true\n"],
  ["ambiguous OAuth classification", "is_oauth2: unknown\n", ""],
  ["expiry without an OAuth flag", "", ""],
])("refuses expired GitLab credentials with %s", async (_name, globalMetadata, local) => {
  const f = await gitlabFixture();
  await f.configure(
    `${globalMetadata}oauth2_expiry_date: "2000-01-01T00:00:00Z"\n${f.hostConfig(secret, local)}`,
  );
  f.settings.gitlabTransports = { [gitlabHost]: "native" };
  expect(await f.runtime.hostStatus(gitlabHost)).toBe("reauthenticate");
  expect(await (await f.provider())?.batch?.(f.matches)).toBeUndefined();
  expect(f.authorization).toEqual([]);
});

it.skipIf(process.platform === "win32")(
  "uses the host expiry over the global expiry and scopes ETags to the current login",
  async () => {
    const f = await gitlabFixture();
    const expiry = '    oauth2_expiry_date: "2099-01-01T00:00:00Z"\n';
    const global = 'is_oauth2: true\noauth2_expiry_date: "2000-01-01T00:00:00Z"\n';
    await f.configure(global + f.hostConfig(secret, expiry));
    f.settings.gitlabTransports = { [gitlabHost]: "native" };
    const provider = await f.provider();
    expect(await provider?.lookupNumber?.(7)).toMatchObject({ number: 7 });
    await f.configure(global + f.hostConfig(f.renewedToken, expiry));
    expect(await provider?.lookupNumber?.(7)).toMatchObject({ number: 7 });
    expect(f.requests[0]).toMatchObject({ etag: undefined });
    expect(f.requests[4]).toMatchObject({ etag: undefined });
    expect(await f.callList()).toEqual(Array.from({ length: 8 }, () => "config path"));
    await f.configure(global + f.hostConfig(f.renewedToken));
    expect(await provider?.lookupNumber?.(7)).toBeUndefined();
    expect(f.requests).toHaveLength(8);
  },
);

it.skipIf(process.platform === "win32")(
  "batches GitLab discovery and bound MRs and resolves the glab config for each native request",
  async () => {
    const f = await gitlabFixture();
    const provider = await f.provider();
    const observed = await provider?.batch?.(f.matches);
    expect(observed?.get("feature/a")).toMatchObject({
      number: 7,
      headSha: head,
      requiredChecks: "unknown",
    });
    expect(observed?.get("feature/b")).toMatchObject({
      number: 8,
      headSha: head,
      requiredChecks: "success",
      checksMeaning: "head-pipeline",
    });
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]).toMatchObject({ variables: { project: gitlabProject, b0: "feature/a" } });
    expect(forgeValue(f.requests[0], ["query"])).toMatch(
      /p0: mergeRequests[\s\S]+mergeable[\s\S]+p1: mergeRequest[\s\S]+headPipeline/u,
    );
    expect(await provider?.batch?.(f.matches)).toEqual(observed);

    expect(await provider?.lookupNumber?.(7)).toMatchObject({
      number: 7,
      requiredChecks: "success",
    });
    expect(f.requests.slice(2)).toEqual([
      { path: `/api/v4/${gitlabPath}`, etag: undefined },
      ...Array.from({ length: 3 }, () => ({ path: `/api/v4/${gitlabPath}`, etag: '"mr"' })),
    ]);
    expect(await f.callList()).toEqual(Array.from({ length: 6 }, () => "config path"));
    expect(new Set(f.authorization)).toEqual(new Set([`Bearer ${secret}`]));
    expect(JSON.stringify(observed)).not.toContain(secret);
  },
);

it.skipIf(process.platform === "win32")(
  "refuses a global GitLab credential even when legacy reads would race a config write",
  async () => {
    const f = await gitlabFixture();
    await f.configure(`token: ${secret}\nhosts:\n  ${gitlabHost}: {}\n`);
    const rotated = `token: ${f.renewedToken}\nhosts:\n  ${gitlabHost}: {}\n`;
    await writeFile(f.racingConfig, rotated, { mode: 0o600 });
    f.settings.gitlabTransports = { [gitlabHost]: "native" };
    const provider = await f.provider();
    expect(await provider?.batch?.(f.matches)).toBeUndefined();
    expect(f.authorization).toEqual([]);
    expect(await readFile(f.configFile, "utf8")).toBe(rotated);
    expect(await f.callList()).toEqual(["config path"]);
    expect((await (await f.provider(true))?.batch?.(f.matches))?.size).toBe(2);
  },
);

it.skipIf(process.platform === "win32")(
  "keeps an expired OAuth token off the wire, reports re-authentication and lets Auto use glab",
  async () => {
    const f = await gitlabFixture();
    const oauth = '    is_oauth2: true\n    oauth2_expiry_date: "2000-01-01T00:00:00Z"\n';
    await f.configure(f.hostConfig(secret, oauth));
    f.settings.gitlabTransports = { [gitlabHost]: "native" };
    const changed = vi.fn();
    f.runtime.onReadinessChanged = changed;
    expect(await f.runtime.hostStatus(gitlabHost)).toBe("reauthenticate");
    expect(await f.runtime.available()).toBe(false);
    const native = await f.provider();
    expect(await native?.batch?.(f.matches)).toBeUndefined();
    expect(changed).toHaveBeenCalledOnce();
    expect(f.authorization).toEqual([]);
    expect(await f.callList()).not.toContain(`auth status --hostname ${gitlabHost}`);
    await writeFile(
      f.refreshedConfig,
      f.hostConfig(f.renewedToken, oauth.replace("2000", "2099")),
      { mode: 0o600 },
    );
    f.settings.gitlabTransports = {};
    const auto = await f.provider();
    expect((await auto?.batch?.(f.matches))?.size).toBe(2);
    expect(await f.callList()).toContain(`auth status --hostname ${gitlabHost}`);
    expect(f.authorization).toEqual([]);
    expect((await auto?.batch?.(f.matches))?.size).toBe(2);
    expect(f.authorization).toEqual([`Bearer ${f.renewedToken}`]);
  },
);

it.skipIf(process.platform === "win32")(
  "does not resend a rejected OAuth token while waiting for a new login",
  async () => {
    const f = await gitlabFixture();
    const oauth = '    is_oauth2: true\n    oauth2_expiry_date: "2099-01-01T00:00:00Z"\n';
    await f.configure(f.hostConfig(secret, oauth));
    f.settings.gitlabTransports = { [gitlabHost]: "native" };
    const provider = await f.provider();
    f.behavior.status = 401;
    expect(await provider?.batch?.(f.matches)).toBeUndefined();
    expect(await f.runtime.hostStatus(gitlabHost)).toBe("reauthenticate");
    expect(await provider?.batch?.(f.matches)).toBeUndefined();
    expect(f.authorization).toEqual([`Bearer ${secret}`]);
    await f.configure(f.hostConfig(f.renewedToken, oauth));
    f.behavior.status = 200;
    expect((await provider?.batch?.(f.matches))?.size).toBe(2);
    expect(await f.runtime.hostStatus(gitlabHost)).toBe("ready");
    expect(f.authorization).toEqual([`Bearer ${secret}`, `Bearer ${f.renewedToken}`]);
  },
);

it.skipIf(process.platform === "win32").each(["same project", "another project"])(
  "migrates an explicit closed GitLab review binding only for the same route (%s)",
  async (scope) => {
    const f = await gitlabFixture();
    const remote = `https://${gitlabHost}/${gitlabProject}.git`;
    const directory = await privateDirectory(f.root);
    const checkout = {
      repository: join(f.root, "repo"),
      path: join(f.root, "review"),
      identity: "registered-review",
      branch: "review-checkout",
    };
    for (const path of [checkout.repository, checkout.path])
      await mkdir(join(path, ".git"), { recursive: true });
    const oldBinding = JSON.stringify([
      "gitlab",
      "4a9367675596445af47426677f5b939c751b00662eaf8e308c7af8815bb12fdc",
      { host: gitlabHost, project: scope === "same project" ? gitlabProject : "another/project" },
    ]);
    await atomicPrivate(directory, "forge.json", {
      version: 1,
      entries: [
        {
          ...checkout,
          remote,
          binding: oldBinding,
          number: 7,
          prBranch: "feature/a",
          pr: { number: 7, headSha: head, state: "OPEN", requiredChecks: "pending" },
        },
      ],
    });
    const inspect = vi.fn(() => Promise.resolve(remote));
    const tracker = new ForgeTracking(directory, inspect, vi.fn(), f.runtime.provider);
    cleanup.push(() => tracker.close());
    f.behavior.closed = true;
    await tracker.load();
    expect(tracker.read(checkout.repository, checkout.path)).toBeUndefined();
    await tracker.poll();
    const request = tracker.read(checkout.repository, checkout.path);
    if (scope === "another project") {
      expect(request).toBeUndefined();
      expect(forgeValue(f.requests[0], ["variables", "b0"])).toBe(checkout.branch);
      return;
    }
    expect(request).toMatchObject({ number: 7, state: "CLOSED" });
    expect(inspect).toHaveBeenCalledWith(expect.objectContaining(checkout), true);
    expect(forgeValue(f.requests[0], ["query"])).toContain('p0: mergeRequest(iid: "7")');
    const saved: unknown = JSON.parse(await readFile(join(directory, "forge.json"), "utf8"));
    expect(forgeValue(saved, ["entries", 0])).toMatchObject({
      ...checkout,
      prBranch: "feature/a",
      number: 7,
      binding: (await f.provider())?.binding,
    });
  },
);

it.skipIf(process.platform === "win32")(
  "evicts rejected GitLab credentials and suppresses fallback and polls at a rate limit",
  async () => {
    const f = await gitlabFixture();
    let provider = await f.provider();
    f.behavior.status = 403;
    expect((await provider?.batch?.(f.matches))?.size).toBe(2);
    f.behavior.status = 200;
    expect((await provider?.batch?.(f.matches))?.size).toBe(2);
    expect((await f.callList()).filter((line) => line === "config path")).toHaveLength(2);
    f.behavior.remaining = true;
    expect((await provider?.batch?.(f.matches))?.size).toBe(2);
    const count = f.requests.length;
    const calls = await f.callList();
    f.runtime.pause("lock", true);
    expect(await provider?.batch?.(f.matches)).toBeUndefined();
    f.runtime.pause("lock", false);
    provider = await f.provider();
    expect(await provider?.batch?.(f.matches)).toBeUndefined();
    expect(f.requests).toHaveLength(count);
    expect(await f.callList()).toEqual(calls);
  },
);

it.skipIf(process.platform === "win32")(
  "cancels in-flight GitLab reads on sleep and shutdown",
  async () => {
    const f = await gitlabFixture();
    const provider = await f.provider();
    f.behavior.slow = true;
    const sleeping = provider?.batch?.(f.matches);
    await vi.waitFor(() => {
      expect(f.requests).toHaveLength(1);
    });
    f.runtime.pause("sleep", true);
    expect(await sleeping).toBeUndefined();
    expect(await provider?.batch?.(f.matches)).toBeUndefined();
    f.runtime.pause("sleep", false);
    const closing = provider?.batch?.(f.matches);
    await vi.waitFor(() => {
      expect(f.requests).toHaveLength(2);
    });
    await f.runtime.close();
    expect(await closing).toBeUndefined();
    expect(await f.callList()).toEqual(["config path", "config path"]);
  },
);

it
  .skipIf(process.platform === "win32")
  .each(["api_host: split.fixture.example\n", 'oauth2_expiry_date: "2000-01-01T00:00:00Z"\n'])(
  "refuses repository-local glab config in a linked checkout and Auto uses glab (%j)",
  async (localConfig) => {
    const f = await gitlabFixture();
    await f.configure(f.hostConfig(secret, '    oauth2_expiry_date: "2099-01-01T00:00:00Z"\n'));
    const admin = join(f.root, "linked-admin");
    const marker = join(f.checkout, ".git");
    await rm(marker, { recursive: true });
    await mkdir(join(admin, "glab-cli"), { recursive: true });
    await writeFile(marker, `gitdir: ${admin}\n`);
    await writeFile(join(admin, "glab-cli", "config.yml"), localConfig);
    f.settings.gitlabTransports = { [gitlabHost]: "native" };
    expect(await f.runtime.hostStatus(gitlabHost, () => Promise.resolve([f.checkout]))).toBe(
      "native-routing",
    );
    expect(await (await f.provider())?.batch?.(f.matches)).toBeUndefined();
    expect(f.authorization).toEqual([]);
    f.settings.gitlabTransports = {};
    expect((await (await f.provider())?.batch?.(f.matches))?.size).toBe(2);
    expect(f.authorization).toEqual([]);
  },
);

it.skipIf(process.platform === "win32")(
  "resolves glab's path on warm polls and refuses simultaneous legacy and XDG candidates",
  async () => {
    const f = await gitlabFixture({ GLAB_CONFIG_DIR: undefined });
    await mkdir(dirname(f.xdg), { recursive: true });
    await mkdir(dirname(f.legacy), { recursive: true });
    await writeFile(f.xdg, f.hostConfig(secret), { mode: 0o600 });
    await writeFile(f.selectedConfig, `${f.xdg}\n`);
    f.settings.gitlabTransports = { [gitlabHost]: "native" };
    const provider = await f.provider();
    expect((await provider?.batch?.(f.matches))?.size).toBe(2);
    await writeFile(f.legacy, f.hostConfig(f.renewedToken), { mode: 0o600 });
    await writeFile(f.selectedConfig, `${f.legacy}\n`);
    expect(await provider?.batch?.(f.matches)).toBeUndefined();
    expect(await f.runtime.hostStatus(gitlabHost)).toBe("native-routing");
    expect(f.authorization).toEqual([`Bearer ${secret}`]);
    await rm(f.xdg);
    expect((await provider?.batch?.(f.matches))?.size).toBe(2);
    expect(f.authorization).toEqual([`Bearer ${secret}`, `Bearer ${f.renewedToken}`]);
  },
);

it
  .skipIf(process.platform === "win32")
  .each(["2099-02-29T00:00:00Z", "2099-01-01T24:00:00Z", "2099", "2099-01-01T00:00:00+24:00"])(
  "refuses an invalid OAuth expiry that a lenient parser could accept (%s)",
  async (expiry) => {
    const f = await gitlabFixture();
    await f.configure(
      f.hostConfig(secret, `    is_oauth2: true\n    oauth2_expiry_date: "${expiry}"\n`),
    );
    f.settings.gitlabTransports = { [gitlabHost]: "native" };
    expect(await f.runtime.hostStatus(gitlabHost)).toBe("reauthenticate");
    expect(await (await f.provider())?.batch?.(f.matches)).toBeUndefined();
    expect(f.authorization).toEqual([]);
  },
);

it.skipIf(process.platform === "win32")(
  "admits OAuth requests only with five minutes left for the socket queue and deadline",
  async () => {
    const f = await gitlabFixture();
    const time = Date.UTC(2050, 0, 1);
    const clock = vi.spyOn(Date, "now").mockReturnValue(time);
    await f.configure(
      f.hostConfig(secret, '    oauth2_expiry_date: "2050-01-01T01:05:00.000+01:00"\n'),
    );
    f.settings.gitlabTransports = { [gitlabHost]: "native" };
    const provider = await f.provider();
    expect((await provider?.batch?.(f.matches))?.size).toBe(2);
    const delayed = await f.provider(false, () => {
      clock.mockReturnValue(time + 1);
      return Promise.resolve();
    });
    expect(await delayed?.batch?.(f.matches)).toBeUndefined();
    clock.mockReturnValue(time + 1);
    expect(await provider?.batch?.(f.matches)).toBeUndefined();
    expect(await f.runtime.hostStatus(gitlabHost)).toBe("reauthenticate");
    expect(f.authorization).toEqual([`Bearer ${secret}`]);
  },
);

it.skipIf(process.platform === "win32")(
  "requires literal, unambiguous credentials in the selected private glab config",
  async () => {
    const f = await gitlabFixture();
    const read = (path = f.configFile, override = join(f.root, "glab-selected")) =>
      readGitLabCredential(
        path,
        gitlabHost,
        { ...f.environment, GLAB_CONFIG_DIR: override },
        new AbortController().signal,
      );
    for (const [path, override] of [
      ["config.yml", undefined],
      [f.configFile, "relative-dir"],
      [join(f.root, "config.yml"), join(f.root, "glab-selected")],
      [join(f.root, "other.yml"), f.root],
    ] as const)
      await expect(read(path, override)).rejects.toThrow("Forge unavailable");

    for (const config of [
      `hosts:\n  ${gitlabHost}:\n    token: ${secret}\n    token: ${f.renewedToken}\n`,
      `token: &global ${secret}\nhosts:\n  ${gitlabHost}:\n    token: *global\n`,
      f.hostConfig(secret, "    api_host: other.example\n"),
      `api_host: other.example\n${f.hostConfig(secret)}`,
      f.hostConfig(secret, `    api_host: ${gitlabHost}\n`),
      `${f.hostConfig(secret)}  another.example:\n    api_host: another.example\n`,
      f.hostConfig(secret, "    api_protocol: http\n"),
      f.hostConfig(secret, "    subfolder: /gitlab\n"),
      f.hostConfig(secret, "    use_keyring: true\n"),
    ]) {
      await f.configure(config);
      await expect(read()).rejects.toThrow("Forge unavailable");
    }
    await f.configure(f.hostConfig(secret, "    is_oauth2: 'true'\n"));
    expect(await f.runtime.hostStatus(gitlabHost)).toBe("ready"); // Auto checks glab.
    f.settings.gitlabTransports = { [gitlabHost]: "native" };
    expect(await f.runtime.hostStatus(gitlabHost)).toBe("reauthenticate");
  },
);
