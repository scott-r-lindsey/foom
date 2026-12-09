import { createServer, request } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { ForgeHttps } from "../../../../src/main/control/forge-https";
import { ForgeRuntime } from "../../../../src/main/control/forge-runtime";
import {
  FORGE_OUTPUT_LIMIT,
  ForgeOutputLimitError,
} from "../../../../src/main/control/forge-execution";
import { forgeValue } from "../../../../src/main/control/forge-mapping";
import type { Settings } from "../../../../src/shared/setup";

const secret = "fixture_" + "x".repeat(30);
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

async function gitlabFixture() {
  const root = await mkdtemp(join(tmpdir(), "foom-native-gitlab-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const calls = join(root, "calls");
  const globalToken = join(root, "global-token");
  await writeFile(globalToken, "");
  await writeFile(
    join(root, "glab"),
    `#!/bin/sh
if [ "$2" = graphql ]; then
  printf 'api graphql\\n' >> "$FIXTURE_CALLS"
else
  printf '%s\\n' "$*" >> "$FIXTURE_CALLS"
fi
case "$*" in
  "config get token --host ${gitlabHost}")
    [ -z "$GITLAB_TOKEN$OAUTH_TOKEN$GITLAB_API_HOST" ] || exit 9
    [ "$GLAB_SEND_TELEMETRY:$GLAB_CHECK_UPDATE:$GLAB_NO_PROMPT" = "0:0:1" ] || exit 9
    printf '%s\\n' '${secret}'
    ;;
  "config get token --global") read -r token < "$FIXTURE_GLOBAL"; printf '%s\\n' "$token" ;;
  "auth status --hostname ${gitlabHost}") exit 0 ;;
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
  const behavior = { status: 200, remaining: false, slow: false };
  const requests: unknown[] = [];
  const { client } = await server((req, res) => {
    if (req.headers.authorization !== `Bearer ${secret}`) {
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
      else res.end(JSON.stringify(rows));
    });
  });
  const settings: Pick<Settings, "forges" | "forgeHosts" | "gitlabTransports"> = {
    forges: { gitlab: true },
    forgeHosts: { [gitlabHost]: "gitlab" },
    gitlabTransports: {},
  };
  const runtime = new ForgeRuntime(
    () => settings,
    () => Promise.resolve(root),
    {
      environment: {
        FIXTURE_CALLS: calls,
        FIXTURE_GLOBAL: globalToken,
        FIXTURE_ROWS: JSON.stringify(rows),
        GITLAB_TOKEN: "wrong",
        OAUTH_TOKEN: "wrong",
        GITLAB_API_HOST: "unassigned.invalid",
      },
      timeoutMs: 1500,
    },
    client,
  );
  cleanup.push(() => runtime.close());
  const provider = (remoteCheckout = false) =>
    runtime.provider(`https://${gitlabHost}/${gitlabProject}.git`, () =>
      Promise.resolve({
        identity: "fixture",
        tracking: true,
        remoteCheckout,
        validate: async () => {},
      }),
    );
  const callList = async () =>
    (await readFile(calls, "utf8"))
      .trim()
      .split("\n")
      .map((line) => line.trimEnd());
  const matches = [{ branch: "feature/a" }, { branch: "feature/b", number: 8 }];
  return { runtime, provider, settings, matches, requests, behavior, callList, globalToken };
}

it.skipIf(process.platform === "win32")(
  "batches GitLab discovery and bound MRs with one cached host credential",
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
    expect(await f.callList()).toEqual([
      `config get token --host ${gitlabHost}`,
      "config get token --global",
    ]);
    expect(JSON.stringify(observed)).not.toContain(secret);
  },
);

it.skipIf(process.platform === "win32")(
  "falls back to CLI in Auto and refuses a global GitLab credential",
  async () => {
    const f = await gitlabFixture();
    await writeFile(f.globalToken, `${secret}\n`);
    const provider = await f.provider();
    expect((await provider?.batch?.(f.matches))?.get("feature/b")?.requiredChecks).toBe("success");
    expect(f.requests).toHaveLength(0);
    expect(await f.callList()).toEqual([
      `config get token --host ${gitlabHost}`,
      "config get token --global",
      `auth status --hostname ${gitlabHost}`,
      expect.stringMatching(/^api graphql/u),
    ]);
    f.settings.gitlabTransports = { [gitlabHost]: "native" };
    expect(await (await f.provider())?.batch?.(f.matches)).toBeUndefined();
    expect(f.requests).toHaveLength(0);
    expect((await (await f.provider(true))?.batch?.(f.matches))?.size).toBe(2);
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
    expect(
      (await f.callList()).filter((line) => line.startsWith("config get token --host")),
    ).toHaveLength(2);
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
    expect(await f.callList()).toEqual([
      `config get token --host ${gitlabHost}`,
      "config get token --global",
      `config get token --host ${gitlabHost}`,
      "config get token --global",
    ]);
  },
);
