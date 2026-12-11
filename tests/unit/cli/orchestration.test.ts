import { expect, it } from "vitest";
import { command } from "../../../src/cli/commands";

const key = ["--idempotency-key", "retry-1"];
it.each([
  [["whoami", "--errors"], "whoami", { errors: true }],
  [
    ["manual", "--section", "orchestrator-playbook", "--page", "1"],
    "manual",
    { section: "orchestrator-playbook", page: 1 },
  ],
  [
    ["session-state", "child", "--include-hosts", "--host", "worker"],
    "session_state",
    { id: "child", host: "worker", includeHosts: true },
  ],
  [
    ["create-worktree", "feature/test", ...key],
    "create_worktree",
    { branch: "feature/test", idempotencyKey: "retry-1" },
  ],
  [
    ["launch", "tree", "--agent", "agy", ...key],
    "launch",
    { worktreeId: "tree", agent: "agy", idempotencyKey: "retry-1" },
  ],
  [
    ["launch", "tree", "--agent", "codex", "--prompt", "x".repeat(16384), ...key],
    "launch",
    { worktreeId: "tree", agent: "codex", prompt: "x".repeat(16384), idempotencyKey: "retry-1" },
  ],
  [["close", "child", ...key], "close", { id: "child", idempotencyKey: "retry-1" }],
  [["stop", "child", ...key], "stop", { id: "child", idempotencyKey: "retry-1" }],
  [
    ["remove-worktree", "tree", ...key],
    "remove_worktree",
    { worktreeId: "tree", idempotencyKey: "retry-1" },
  ],
  [["tail", "child", "--lines", "40"], "tail", { id: "child", lines: 40 }],
  [["tail", "child"], "tail", { id: "child" }],
  [
    ["wait-for", "a", "b", "--after", '{"a":"rev"}', "--timeout-ms", "30000"],
    "wait_for",
    { ids: ["a", "b"], after: { a: "rev" }, timeoutMs: 30000 },
  ],
  [["wait-for", "a"], "wait_for", { ids: ["a"] }],
  [["wait-for"], "wait_for", {}],
  [
    ["wait-for", "--until", "attention", "--timeout", "25"],
    "wait_for",
    { untilEvent: true, until: "attention", timeoutMs: 25000 },
  ],
  [
    ["wait-for", "a", "--until-event", "--until", "handoff"],
    "wait_for",
    { ids: ["a"], untilEvent: true, until: "handoff" },
  ],
] as const)("maps command %j to the control API", (args, method, params) => {
  expect(command(args)).toEqual({ method, params });
});
it.each([
  ["create-worktree", "branch"],
  ["create-worktree", "  -option", ...key],
  ["create-worktree", "with space", ...key],
  ["create-worktree", "x".repeat(201), ...key],
  ["create-worktree", "bad\u202e", ...key],
  ["launch", "tree", "--agent", "shell", ...key],
  ["launch", "tree", "--agent", "claude", "--prompt", "", ...key],
  ["launch", "tree", "--agent", "claude", "--prompt", "-option", ...key],
  ["launch", "tree", "--agent", "claude", "--prompt", "bad\0", ...key],
  ["launch", "tree", "--agent", "claude", "--prompt", "é".repeat(8193), ...key],
  ["stop", "bad/id", ...key],
  ["close", "child"],
  ["close", "bad/id", ...key],
  ["close", "child", ...key, "--force", "true"],
  ["remove-worktree", "tree", ...key, "--force", "true"],
  ["tail", "child", "--lines", "0"],
  ["tail", "child", "--lines", "41"],
  ["tail", "child", "--lines", "1.5"],
  ["tail", "child", "--lines"],
  ["tail", "child", "--lines", "1", "--lines", "2"],
  ["tail"],
  ["wait-for", "--until", "working"],
  ["wait-for", "--until", "handoff", "--until", "attention"],
  ["wait-for", "a", "a"],
  ["wait-for", ...Array.from({ length: 17 }, (_, i) => `child-${String(i)}`)],
  ["wait-for", "a", "--after", "bad"],
  ["wait-for", "a", "--after", "null"],
  ["wait-for", "a", "--after", "[]"],
  ["wait-for", "a", "--after", '{"b":"rev"}'],
  ["wait-for", "a", "--after", '{"a":3}'],
  ["wait-for", "a", "--timeout-ms", "30001"],
  ["wait-for", "a", "--timeout-ms", "-1"],
  ["wait-for", "a", "--timeout-ms", "01"],
  ["whoami", "--token", "SECRET"],
  ["whoami", "--errors", "--errors"],
  ["manual", "--page", "1"],
  ["manual", "--section", "start", "--page", "01"],
  ["session-state", "child", "--include-hosts", "--include-hosts"],
  ["unknown"],
])("rejects malformed orchestration argv %j", (...args) => {
  expect(() => command(args)).toThrow("invalid_request");
});

it("parses prompts and keys with bounded validated input", () => {
  expect(command(["prompt", "child", ...key, "--text", "line\nline"])).toEqual({
    method: "prompt",
    params: { id: "child", idempotencyKey: "retry-1", text: "line\nline" },
  });
  expect(command(["send-keys", "child", ...key, "--keys", "down,y,enter"])).toEqual({
    method: "send_keys",
    params: { id: "child", idempotencyKey: "retry-1", keys: ["down", "y", "enter"] },
  });
  for (const text of ["", "yes\r", "\u2028", "é".repeat(8193)])
    expect(() => command(["prompt", "child", ...key, "--text", text])).toThrow("invalid_request");
  for (const keys of ["", "enter,bad", "Y", "enter,", Array(65).fill("y").join(",")])
    expect(() => command(["send-keys", "child", ...key, "--keys", keys])).toThrow(
      "invalid_request",
    );
  expect(() => command(["reply", "child", ...key, "--text", "answer"])).toThrow("invalid_request");
});

it("parses PR adoption without branch, remote or path parameters", () => {
  expect(command(["create-worktree", "--pull-request", "337", ...key])).toEqual({
    method: "create_worktree",
    params: { pullRequest: 337, idempotencyKey: "retry-1" },
  });
  for (const args of [
    ["create-worktree", "branch", "--pull-request", "337", ...key],
    ["create-worktree", "--pull-request", "0", ...key],
    ["create-worktree", "--pull-request", "9007199254740992", ...key],
    ["create-worktree", "--pull-request", "337", "--remote", "other", ...key],
  ])
    expect(() => command(args)).toThrow("invalid_request");
});

it("parses agent preview console commands without operation keys", () => {
  expect(command(["open-preview", "docs/plan.md"])).toEqual({
    method: "open_preview",
    params: { path: "docs/plan.md" },
  });
  expect(command(["previews"])).toEqual({ method: "list_previews", params: {} });
  expect(command(["close-preview", "opaque"])).toEqual({
    method: "close_preview",
    params: { previewId: "opaque" },
  });
  for (const args of [
    ["open-preview"],
    ["open-preview", ""],
    ["open-preview", "a\nb.md"],
    ["open-preview", "x".repeat(1025)],
    ["previews", "extra"],
    ["close-preview", ""],
  ])
    expect(() => command(args)).toThrow("invalid_request");
});

it("passes a syntactically valid custom agent ID to main, which owns launch authority and availability", () => {
  expect(command(["launch", "tree", "--agent", "foom-test-agent", ...key])).toEqual({
    method: "launch",
    params: { worktreeId: "tree", agent: "foom-test-agent", idempotencyKey: "retry-1" },
  });
  for (const agent of ["/bin/agent", "Agent", "x".repeat(41), "shell"])
    expect(() => command(["launch", "tree", "--agent", agent, ...key])).toThrow();
});

it("parses blocking waits, optional owned-child targets and overall deadlines", () => {
  expect(command(["wait-for", "--until-event"])).toEqual({
    method: "wait_for",
    params: { untilEvent: true },
  });
  expect(command(["wait-for", "child", "--until-event", "--timeout", "60"])).toEqual({
    method: "wait_for",
    params: { ids: ["child"], untilEvent: true, timeoutMs: 60000 },
  });
  expect(command(["wait-for", "--until-event", "--after", '{"child":"rev"}'])).toEqual({
    method: "wait_for",
    params: { untilEvent: true, after: { child: "rev" } },
  });
  for (const args of [
    ["--until-event", "--until-event"],
    ["--timeout", "60"],
    ["--until-event", "--timeout", "-1"],
    ["--until-event", "--timeout", "2147484"],
    ["--until-event", "--timeout", "1", "--timeout-ms", "1"],
  ])
    expect(() => command(["wait-for", "child", ...args])).toThrow("invalid_request");
});

it("parses review mode only with a PR number", () => {
  expect(command(["create-worktree", "--pull-request", "843", "--review", ...key])).toEqual({
    method: "create_worktree",
    params: { pullRequest: 843, review: true, idempotencyKey: "retry-1" },
  });
  for (const args of [
    ["create-worktree", "branch", "--review", ...key],
    ["create-worktree", "--review", ...key],
    ["create-worktree", "--pull-request", "843", "--review", "--review", ...key],
  ])
    expect(() => command(args)).toThrow("invalid_request");
});

it("maps child and reviewer selections without accepting free-form argv", () => {
  expect(
    command([
      "launch",
      "tree",
      "--agent",
      "codex",
      "--model",
      "test/model",
      "--effort",
      "high",
      "--review-model",
      "reviewer",
      "--review-effort",
      "low",
      ...key,
    ]).params,
  ).toEqual({
    worktreeId: "tree",
    agent: "codex",
    model: "test/model",
    effort: "high",
    idempotencyKey: "retry-1",
    review: { postFindings: false, model: "reviewer", effort: "low" },
  });
  for (const flag of ["--model", "--effort", "--review-model", "--review-effort"])
    expect(() =>
      command(["launch", "tree", "--agent", "codex", flag, "bad=value", ...key]),
    ).toThrow("invalid_request");
  expect(() =>
    command(["launch", "tree", "--agent", "codex", "--args", "--bypass", ...key]),
  ).toThrow("invalid_request");
});

it("accepts host selection only on the host-aware commands and rejects option/shell injection", () => {
  expect(command(["create-worktree", "feature", "--host", "user@worker", ...key])).toMatchObject({
    params: { host: "user@worker", branch: "feature" },
  });
  expect(command(["launch", "tree", "--host", "worker", "--agent", "codex", ...key])).toMatchObject(
    { params: { host: "worker" } },
  );
  expect(command(["sessions", "--host", "worker"])).toEqual({
    method: "sessions",
    params: { host: "worker" },
  });
  expect(command(["session-state", "child", "--host", "worker"])).toEqual({
    method: "session_state",
    params: { id: "child", host: "worker" },
  });
  for (const args of [
    ["launch", "tree", "--agent", "codex", "--host", "-evil", ...key],
    ["sessions", "--host", "a;b"],
    ["session-state", "child", "--host", "-evil"],
    ["session-state"],
    ["stop", "child", "--host", "worker", ...key],
  ])
    expect(() => command(args)).toThrow("invalid_request");
});

it("parses explicit PR bindings and one-shot review scope", () => {
  expect(command(["launch", "tree", "--agent", "claude", "--pull-request", "972", ...key])).toEqual(
    {
      method: "launch",
      params: { worktreeId: "tree", agent: "claude", pullRequest: 972, idempotencyKey: "retry-1" },
    },
  );
  expect(
    command([
      "review",
      "--pull-request",
      "972",
      "--since",
      "a".repeat(40),
      "--focus",
      "Check zero input",
      ...key,
    ]),
  ).toEqual({
    method: "review",
    params: {
      pullRequest: 972,
      since: "a".repeat(40),
      focus: "Check zero input",
      idempotencyKey: "retry-1",
    },
  });
});
it.each([
  ["review", ...key],
  ["review", "--pull-request", "0", ...key],
  ["review", "--pull-request", "1", "--since", "HEAD;echo", ...key],
  ["review", "--pull-request", "1", "--focus", "bad\0", ...key],
  ["review", "--pull-request", "1", "--post-findings", "yes", ...key],
  ["review", "--pull-request", "1", "--agent", "--evil", ...key],
])("refuses malformed review request %j", (...args) => {
  expect(() => command(args)).toThrow("invalid_request");
});

it.each(["claude", "codex", "agy", "copilot", "opencode", "pi"])(
  "preserves explicit and omitted provider choices for %s",
  (agent) => {
    expect(
      command(["review", "--pull-request", "1", "--agent", agent, ...key]).params,
    ).toMatchObject({ agent });
    expect(command(["launch", "tree", ...key]).params).not.toHaveProperty("agent");
    expect(
      command(["launch", "tree", "--review-rounds", "2", ...key]).params["review"],
    ).not.toHaveProperty("agent");
  },
);

it("parses an explicit owned author for shared review and rejects malformed IDs", () => {
  expect(
    command(["review", "--pull-request", "7", "--author", "child-1", ...key]).params,
  ).toMatchObject({ pullRequest: 7, authorId: "child-1" });
  expect(() =>
    command(["review", "--pull-request", "7", "--author", "../foreign", ...key]),
  ).toThrow("invalid_request");
});

it("parses dispatcher inventory and launch arguments with absolute registered path selectors", () => {
  expect(command(["repos"])).toEqual({ method: "repos", params: {} });
  expect(command(["repos", "--after", "/code/team/project A", "--limit", "4"])).toEqual({
    method: "repos",
    params: { after: "/code/team/project A", limit: 4 },
  });
  expect(
    command([
      "launch-orchestrator",
      "/code/team/project A",
      "--agent",
      "codex",
      "--host",
      "desk",
      "--prompt",
      "Check status",
      "--reason",
      "Prepare a report",
      ...key,
    ]),
  ).toEqual({
    method: "launch_orchestrator",
    params: {
      repo: "/code/team/project A",
      agent: "codex",
      host: "desk",
      prompt: "Check status",
      reason: "Prepare a report",
      idempotencyKey: "retry-1",
    },
  });
  for (const args of [
    ["repos", "--after", "../outside"],
    ["repos", "--limit", "17"],
    ["repos", "--limit", "2", "--limit", "3"],
    ["launch-orchestrator", "../outside", "--agent", "codex", "--prompt", "Check", ...key],
    ["elevate-dispatcher"],
  ]) {
    expect(() => command(args)).toThrow("invalid_request");
  }
});

it("parses attention wait cursors and bounds without child IDs", () => {
  expect(
    command([
      "wait-for",
      "--attention",
      "--cursor",
      "cursor",
      "--board-after",
      "board",
      "--timeout",
      "25",
    ]),
  ).toEqual({
    method: "wait_for",
    params: { mode: "attention", cursor: "cursor", boardAfter: "board", timeoutMs: 25000 },
  });
  expect(command(["wait-for", "--attention", "--timeout-ms", "0"])).toEqual({
    method: "wait_for",
    params: { mode: "attention", timeoutMs: 0 },
  });
  for (const args of [
    ["child", "--attention"],
    ["--attention", "--attention"],
    ["--attention", "--until-event"],
    ["--attention", "--after", "{}"],
    ["--attention", "--timeout", "31"],
    ["--attention", "--timeout-ms", "30001"],
    ["--attention", "--timeout", "1", "--timeout-ms", "1"],
  ])
    expect(() => command(["wait-for", ...args])).toThrow("invalid_request");
});
