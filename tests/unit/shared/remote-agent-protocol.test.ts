import { remoteControlDeadline } from "../../../src/shared/remote-agent-deadline";
import { CHILD_GUIDANCE } from "../../../src/shared/control-guidance";
import { dispatcherLaunch } from "../../../src/shared/dispatcher-validation";
import { expect, test } from "vitest";
import {
  remoteAgentSpec,
  withLegacyValidationGuidance,
  remoteAgentReady,
  remoteControlResult,
  remoteHook,
  remotePublicResult,
  remotePath,
  record,
  keys,
} from "../../../src/shared/remote-agent-protocol";
import {
  remoteRequest,
  remoteResponse,
  RemoteFrames,
  remoteFrame,
} from "../../../src/shared/remote-host-protocol";

const spec = {
  agent: "claude",
  repository: "/repo",
  worktree: "/worktree",
  defaults: [],
  hooks: true,
};
test("legacy slot guidance preserves absent and bounded prompts and dispatcher launches", () => {
  expect(withLegacyValidationGuidance(spec)).toBe(spec);
  expect(withLegacyValidationGuidance({ ...spec, prompt: "Run checks" }).prompt).toMatch(
    /shared host validation schedule or wrapper.\n\nRun checks$/,
  );
  const maximum = { ...spec, prompt: "x".repeat(16384) };
  expect(withLegacyValidationGuidance(maximum)).toBe(maximum);
  const orchestrator = {
    ...spec,
    worktree: spec.repository,
    orchestratorOrigin: "https://example.test/repo",
  };
  expect(withLegacyValidationGuidance(orchestrator)).toBe(orchestrator);
});
const identity = {
  type: "identity",
  alias: "11111111-1111-4111-8111-111111111111",
  role: "child",
  capabilities: ["whoami", "manual", "handoff"],
};
const signal = {
  terminalId: "hub-secret",
  action: "working",
  signal: "plugin:claude:prompt",
  channel: "lifecycle",
  caseId: "prompt",
  conversationId: "conversation",
};
test("registered-host dispatcher launch accepts a Markdown bullet through agent-open validation", () => {
  const launch = dispatcherLaunch({
    repo: "/code/team/billing",
    agent: "claude",
    host: "fixture-host",
    prompt: "  - Review the fixture.",
    idempotencyKey: "review",
  });
  const wire = {
    type: "agent-open",
    id: "fixture-session",
    request: 1,
    profile: "a".repeat(32),
    cols: 80,
    rows: 24,
    spec: {
      ...spec,
      worktree: spec.repository,
      orchestratorOrigin: "https://example.test/repo.git",
      prompt: launch.prompt,
    },
  };
  expect(remoteRequest(wire)).toBe(true);
  for (const prompt of [" ", "-\0", "-\u202E", "é".repeat(8193)])
    expect(remoteRequest({ ...wire, spec: { ...wire.spec, prompt } })).toBe(false);
});

test("remote orchestrator wire fields are bounded and use their own result shape", () => {
  const launch = {
    ...spec,
    agent: "codex",
    worktree: spec.repository,
    orchestratorOrigin: "https://example.test/repo.git",
    permissionLevel: "workspace",
  };
  expect(remoteAgentSpec(launch)).toBe(true);
  for (const patch of [
    { worktree: "/foreign" },
    { checkoutIdentity: "0".repeat(64) },
    { orchestratorOrigin: "" },
    { orchestratorOrigin: "https://example.test /repo.git" },
    { permissionLevel: "unknown" },
  ])
    expect(remoteAgentSpec({ ...launch, ...patch })).toBe(false);
  const parent = {
    ...identity,
    role: "orchestrator",
    capabilities: ["whoami", "sessions", "session_state"],
  };
  expect(remoteControlResult(parent)).toBe(true);
  expect(
    remoteControlResult({ ...parent, capabilities: [...parent.capabilities, "open_preview"] }),
  ).toBe(false);
  expect(remoteControlResult({ ...parent, capabilities: ["sessions"] })).toBe(false);
  expect(remoteControlResult({ ...parent, capabilities: [...parent.capabilities, "whoami"] })).toBe(
    false,
  );
  if (remoteControlResult(parent))
    expect(remotePublicResult(parent)).toMatchObject({ role: "orchestrator" });
  const result = { type: "orchestrator-result", payload: '{"sessions":[]}' };
  expect(remoteControlResult(result)).toBe(true);
  if (remoteControlResult(result)) expect(remotePublicResult(result)).toEqual({ sessions: [] });
  for (const payload of ["[1]", "invalid", null])
    expect(remoteControlResult({ ...result, payload })).toBe(false);
  const noCommits = { type: "orchestrator-error", error: "no_commits" } as const;
  expect(remoteControlResult(noCommits)).toBe(true);
  expect(remotePublicResult(noCommits)).toMatchObject({
    error: "no-commits",
    message:
      "This repository has no commits yet. Make an initial commit on the default branch first.",
  });
  const error = { type: "orchestrator-error", error: "not_found" };
  if (remoteControlResult(error)) expect(remotePublicResult(error)).toEqual({ error: "not_found" });
  expect(remoteControlResult({ ...error, error: "private exception text" })).toBe(false);
});
test("agent launch requests admit bounded literal data and reject unknown capabilities, invalid paths, arguments and prompts", () => {
  expect(remoteAgentSpec(spec)).toBe(true);
  expect(remoteAgentSpec({ ...spec, checkoutIdentity: "a".repeat(64) })).toBe(true);
  expect(remoteAgentSpec({ ...spec, checkoutIdentity: "invalid" })).toBe(false);
  expect(
    remoteAgentSpec({ ...spec, prompt: "Task\nsecond line", conversationId: "conversation" }),
  ).toBe(true);
  for (const value of [
    null,
    [],
    {},
    { ...spec, agent: "../claude" },
    { ...spec, hooks: 1 },
    { ...spec, terminalId: "id" },
    { ...spec, defaults: "--help" },
    { ...spec, defaults: [null] },
    { ...spec, defaults: ["x".repeat(20481)] },
    { ...spec, defaults: Array(257).fill("a") },
    { ...spec, defaults: Array(10).fill("x".repeat(10000)) },
    { ...spec, prompt: "" },
    { ...spec, prompt: " -flag" },
    { ...spec, prompt: "\0" },
    { ...spec, prompt: "x".repeat(16385) },
    { ...spec, conversationId: "../bad" },
    { ...spec, repository: "relative" },
    { ...spec, worktree: "/a/../b" },
  ])
    expect(remoteAgentSpec(value)).toBe(false);
  for (const value of [null, 1, "/a/./b", "/a\nb", "relative", "x".repeat(4097)])
    expect(remotePath(value)).toBe(false);
  expect(record([])).toBe(false);
  expect(keys({ extra: true }, [])).toBe(false);
  expect(remoteAgentReady({ hooks: false, mcp: false })).toBe(true);
  expect(
    remoteAgentReady({
      hooks: true,
      mcp: true,
      channels: ["lifecycle"],
      conversationId: "conversation",
    }),
  ).toBe(true);
  for (const value of [
    null,
    {},
    { hooks: 1, mcp: false },
    { hooks: false, mcp: 1 },
    { hooks: false, mcp: false, channels: "bad" },
    { hooks: false, mcp: false, channels: Array(17).fill("id") },
    { hooks: false, mcp: false, channels: [1] },
    { hooks: false, mcp: false, conversationId: "/bad" },
    { hooks: false, mcp: false, extra: true },
  ])
    expect(remoteAgentReady(value)).toBe(false);
});
test("reduced hooks carry only typed evidence and reject raw payloads or invalid normalization", () => {
  expect(remoteHook(signal)).toBe(true);
  expect(
    remoteHook({
      ...signal,
      endsTurn: false,
      recoverTurn: true,
      fullyIdle: false,
      terminationReason: "error",
    }),
  ).toBe(true);
  for (const field of [
    "terminalId",
    "action",
    "signal",
    "channel",
    "caseId",
    "conversationId",
    "endsTurn",
    "recoverTurn",
    "fullyIdle",
    "terminationReason",
  ])
    expect(remoteHook({ ...signal, [field]: null })).toBe(false);
  for (const value of [
    null,
    {},
    { ...signal, payload: { message: "secret" } },
    { ...signal, signal: "claude:Stop" },
    { ...signal, conversationId: "../path" },
  ])
    expect(remoteHook(value)).toBe(false);
});
test("remote result schema is exact, bounded and finite, including manual pages and fixed failures", () => {
  const handoff = {
    type: "handoff",
    seq: 1,
    status: "done",
    timestamp: "2026-10-24T00:00:00.000Z",
  };
  const sections = {
    type: "manual",
    value: { sections: [{ id: "intro", title: "Intro", summary: "Reference" }] },
  };
  const page = {
    type: "manual",
    value: { id: "intro", title: "Intro", text: "Reference\ntext", page: 0, nextPage: 1 },
  };
  for (const value of [
    identity,
    handoff,
    sections,
    page,
    { ...page, value: { id: "intro", title: "Intro", text: "", page: 0 } },
  ])
    expect(remoteControlResult(value)).toBe(true);
  for (const error of [
    "phase_2_restricted",
    "unavailable",
    "invalid_request",
    "unauthorized",
    "no_parent",
  ]) {
    const result = { type: "error", error };
    expect(remoteControlResult(result)).toBe(true);
  }
  for (const value of [
    null,
    {},
    { type: "unknown" },
    { ...identity, terminalId: "secret" },
    { ...identity, alias: "bad" },
    { ...identity, role: "orchestrator" },
    { ...identity, capabilities: ["whoami", "manual", "launch"] },
    { ...identity, capabilities: ["whoami", "whoami", "manual"] },
    { ...identity, capabilities: "whoami" },
    { ...identity, capabilities: [] },
    { ...handoff, seq: 0 },
    { ...handoff, status: "unknown" },
    { ...handoff, timestamp: "bad" },
    { ...handoff, terminalId: "secret" },
    { type: "error", error: "arbitrary text" },
    { type: "manual", value: null },
    { type: "manual", value: { sections: [null] } },
    { type: "manual", value: { sections: "bad" } },
    { type: "manual", value: { sections: Array(101).fill({}) } },
    { type: "manual", value: { sections: [{ id: "i", title: "t", summary: "s", extra: 1 }] } },
    { ...page, extra: 1 },
    { ...page, value: { id: "i", title: "t", text: "x".repeat(4097), page: 0 } },
    { ...page, value: { id: "i", title: "t", text: "x", page: -1 } },
    { ...page, value: { id: "i", title: "t", text: "x", page: 0, nextPage: 0 } },
    {
      type: "manual",
      value: {
        sections: Array(100).fill({
          id: "💡".repeat(100),
          title: "💡".repeat(100),
          summary: "💡".repeat(80),
        }),
      },
    },
  ])
    expect(remoteControlResult(value)).toBe(false);
  if (!remoteControlResult(identity) || !remoteControlResult(handoff) || !remoteControlResult(page))
    throw new Error("Invalid fixture");
  expect(remotePublicResult(identity)).toEqual({
    alias: identity.alias,
    role: "child",
    capabilities: identity.capabilities,
    guidance: CHILD_GUIDANCE,
  });
  expect(remotePublicResult(handoff)).toEqual({
    seq: 1,
    status: "done",
    timestamp: handoff.timestamp,
  });
  expect(remotePublicResult(page)).toEqual(page.value);
  expect(remotePublicResult({ type: "error", error: "unavailable" })).toEqual({
    error: "unavailable",
    reason: "service-unavailable",
  });
});
test("versioned wire additions reject foreign IDs, unknown fields and oversized relay payloads on both ends", () => {
  const open = { type: "agent-open", id: "secret", request: 1, cols: 80, rows: 24, spec };
  expect(remoteRequest(open)).toBe(true);
  expect(remoteRequest({ ...open, spec: { ...spec, command: "hub-executable" } })).toBe(false);
  expect(remoteRequest({ ...open, extra: true })).toBe(false);
  const call = { type: "agent-call", id: "secret", call: 1, method: "whoami", params: {} };
  expect(remoteResponse(call)).toBe(true);
  for (const value of [
    { ...call, call: 0 },
    { ...call, method: "x".repeat(65) },
    { ...call, params: [] },
    { ...call, params: { x: "x".repeat(65537) } },
    { ...call, extra: true },
  ])
    expect(remoteResponse(value)).toBe(false);
  expect(remoteResponse({ type: "agent-hook", id: "hub-secret", signal })).toBe(true);
  expect(remoteResponse({ type: "agent-hook", id: "other", signal })).toBe(false);
  expect(
    remoteResponse({ type: "agent-ready", id: "secret", ready: { hooks: false, mcp: false } }),
  ).toBe(true);
  expect(remoteRequest({ type: "agent-reply", id: "secret", call: 1, result: identity })).toBe(
    true,
  );
  for (const value of [
    { type: "agent-reply", id: "secret", call: 0, result: identity },
    { type: "agent-reply", id: "secret", call: 1, result: { ...identity, terminalId: "secret" } },
  ])
    expect(remoteRequest(value)).toBe(false);
  const messages: unknown[] = [];
  if (!remoteRequest(open)) throw new Error("Invalid open fixture");
  new RemoteFrames().push(remoteFrame(open), (value) => messages.push(value));
  expect(messages).toEqual([open]);
});

test("tool params are validated on the host with the same handoff/review contract before relay", async () => {
  const { remoteControlParams } = await import("../../../src/shared/remote-agent-protocol");
  expect(
    remoteControlParams("handoff", {
      status: "done",
      summary: "Report",
      idempotencyKey: "report",
      review: { verdict: "clean" },
    }),
  ).toEqual({
    status: "done",
    summary: "Report",
    idempotencyKey: "report",
    review: { verdict: "clean" },
    links: [],
  });
  expect(remoteControlParams("manual", {})).toEqual({});
  expect(remoteControlParams("manual", { section: "intro", page: 0 })).toEqual({
    section: "intro",
    page: 0,
  });
  expect(remoteControlParams("sessions", { id: "opaque" })).toEqual({ id: "opaque" });
  for (const until of ["handoff", "attention"]) {
    const params = remoteControlParams("wait_for", { until });
    expect(params).toEqual({ until, timeoutMs: 25000 });
    expect(remoteControlDeadline("wait_for", { until })).toBe(30000);
    expect(remoteControlDeadline("wait_for", params)).toBe(30000);
  }
  for (const [method, params] of [
    ["whoami", { role: "orchestrator" }],
    ["manual", { section: "" }],
    ["manual", { section: 1 }],
    ["manual", { page: 0 }],
    ["manual", { section: "intro", page: -1 }],
    ["manual", { section: "intro", page: 0.5 }],
    ["manual", { section: "intro", page: "0" }],
    ["manual", { path: "/hub/file" }],
    [
      "handoff",
      { status: "done", summary: "report", parentId: "parent", idempotencyKey: "report" },
    ],
    [
      "handoff",
      {
        status: "blocked",
        summary: "report",
        review: { verdict: "clean" },
        idempotencyKey: "report",
      },
    ],
  ] as const)
    expect(() => remoteControlParams(method, params)).toThrow("invalid_request");
});

test("remote review evidence is bounded, closed and requires a checkout identity", () => {
  const snapshot = { head: "a".repeat(40), digest: "b".repeat(64) };
  const bound = { ...spec, checkoutIdentity: "c".repeat(64), reviewSnapshot: snapshot };
  expect(remoteAgentSpec(bound)).toBe(true);
  expect(remoteAgentSpec({ ...bound, reviewSnapshot: { ...snapshot, clean: true } })).toBe(true);
  expect(remoteAgentSpec({ ...bound, reviewSnapshot: { ...snapshot, clean: false } })).toBe(true);
  expect(remoteAgentSpec({ ...spec, reviewSnapshot: snapshot })).toBe(false);
  for (const evidence of [
    null,
    {},
    { ...snapshot, terminalId: "hub" },
    { ...snapshot, head: "bad" },
    { ...snapshot, head: 1 },
    { ...snapshot, digest: null },
    { ...snapshot, clean: "true" },
    { ...snapshot, digest: "f".repeat(65) },
  ]) {
    expect(remoteAgentSpec({ ...bound, reviewSnapshot: evidence })).toBe(false);
  }
});

test("gives a remote attention wait its default deadline plus relay time", () => {
  expect(remoteControlDeadline("wait_for", { mode: "attention" })).toBe(30000);
  expect(remoteControlDeadline("wait_for", { mode: "attention", timeoutMs: 30000 })).toBe(35000);
  expect(remoteControlDeadline("wait_for", { mode: "attention", timeoutMs: 0 })).toBe(10000);
  expect(remoteControlDeadline("wait_for", {})).toBe(10000);
  expect(remoteControlDeadline("wait_for", null)).toBe(10000);
  expect(remoteControlDeadline("wait_for", { timeoutMs: 30001 })).toBe(10000);
  expect(remoteControlDeadline("wait_for", { timeoutMs: -1 })).toBe(10000);
  expect(remoteControlDeadline("wait_for", { timeoutMs: 1.5 })).toBe(10000);
  expect(remoteControlDeadline("wait_for", { timeoutMs: "5000" })).toBe(10000);
  expect(remoteControlDeadline("create_worktree", {})).toBeGreaterThan(35000);
  expect(remoteControlDeadline("launch", {})).toBeGreaterThan(
    remoteControlDeadline("create_worktree", {}),
  );
});
