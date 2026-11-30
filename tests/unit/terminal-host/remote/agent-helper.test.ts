import { object } from "../../../../src/shared/control-validation";
import { CHILD_GUIDANCE } from "../../../../src/shared/control-guidance";
import { Readable, PassThrough } from "node:stream";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  boundedInput,
  observeRemote,
  remoteCli,
  remoteMcp,
} from "../../../../src/terminal-host/remote/agent-helper";
import { endpointRequest } from "../../../../src/terminal-host/remote/agent-endpoint";
import type { RemoteControlResult } from "../../../../src/shared/remote-agent";
vi.mock("../../../../src/terminal-host/remote/agent-endpoint", () => ({
  endpointRequest: vi.fn(),
}));
const identity: RemoteControlResult = {
  type: "identity",
  alias: "11111111-1111-4111-8111-111111111111",
  role: "child",
  capabilities: ["whoami", "manual", "handoff"],
};
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ah-"));
  vi.mocked(endpointRequest).mockReset().mockResolvedValue(identity);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
function output() {
  const pipe = new PassThrough();
  const chunks: string[] = [];
  pipe.on("data", (bytes: Buffer) => chunks.push(bytes.toString()));
  return { pipe, text: () => chunks.join("") };
}
const input = (text: string) => Readable.from([text]);
test("bounds UTF-8 input before parsing or forwarding", async () => {
  expect(await boundedInput(Readable.from(["hello", Buffer.from(" 🌙")]))).toBe("hello 🌙");
  await expect(boundedInput(input("large"), 2)).rejects.toThrow("too large");
  await expect(boundedInput(Readable.from([42]))).rejects.toThrow("Invalid");
  await expect(boundedInput(Readable.from([Buffer.from([255])]))).rejects.toThrow();
});
test("observer is neutral, bounds payloads and allocates ordered sequence locally", async () => {
  const order = join(root, "order");
  await writeFile(order, "0");
  const out = output();
  await observeRemote(
    ["lifecycle", "stdin", "empty-json-first", "ordered", "Stop"],
    input('{"conversationId":"conversation"}'),
    out.pipe,
    { FOOM_HOOK_ORDER: order },
  );
  expect(out.text()).toBe("{}\n");
  expect(await readFile(order, "utf8")).toBe("1");
  expect(endpointRequest).toHaveBeenCalledWith(
    "/hook",
    {
      channel: "lifecycle",
      event: "Stop",
      sequence: "1",
      payload: { conversationId: "conversation" },
    },
    { FOOM_HOOK_ORDER: order },
  );
  await observeRemote(
    ["notify", "argv-last", "silent", "unordered", "codex", '{"type":"agent-turn-complete"}'],
    input("ignored"),
    out.pipe,
    {},
  );
  expect(endpointRequest).toHaveBeenLastCalledWith(
    "/hook",
    { channel: "notify", event: "", payload: { type: "agent-turn-complete" } },
    {},
  );
  vi.mocked(endpointRequest).mockClear();
  for (const args of [
    [],
    ["bad/channel", "stdin", "silent", "unordered"],
    ["channel", "external", "silent", "unordered"],
    ["channel", "stdin", "bad", "unordered"],
    ["channel", "stdin", "silent", "bad"],
    ["channel", "stdin", "silent", "ordered"],
  ])
    await observeRemote(args, input("{}"), out.pipe, {});
  for (const previous of ["invalid", "2147483647"]) {
    await writeFile(order, previous);
    await observeRemote(["lifecycle", "stdin", "silent", "ordered"], input("{}"), out.pipe, {
      FOOM_ORDER_lifecycle: order,
    });
  }
  await mkdir(order + ".lock");
  await observeRemote(["lifecycle", "stdin", "silent", "ordered"], input("{}"), out.pipe, {
    FOOM_ORDER_lifecycle: order,
  });
  await observeRemote(
    ["lifecycle", "stdin", "silent", "unordered"],
    input("not json"),
    out.pipe,
    {},
  );
  await observeRemote(
    ["notify", "argv-last", "silent", "unordered", "x".repeat(65537)],
    input(""),
    out.pipe,
    {},
  );
  await observeRemote(["notify", "argv-last", "silent", "unordered"], input(""), out.pipe, {});
  expect(endpointRequest).not.toHaveBeenCalled();
});
test("CLI handoff reads bounded stdin or regular files and exposes only supported commands", async () => {
  vi.mocked(endpointRequest).mockResolvedValue({
    type: "handoff",
    seq: 1,
    status: "done",
    timestamp: "2026-10-24T00:00:00.000Z",
  });
  const args = [
    "handoff",
    "--status",
    "done",
    "--summary-file",
    "-",
    "--idempotency-key",
    "report",
    "--link",
    "https://example.test/a",
    "--link",
    "https://example.test/b",
    "--review",
    '{"verdict":"clean"}',
    "--json",
  ];
  expect(await remoteCli(args, input("Report"))).toMatchObject({ seq: 1, status: "done" });
  expect(endpointRequest).toHaveBeenLastCalledWith("/call", {
    method: "handoff",
    params: {
      status: "done",
      summary: "Report",
      idempotencyKey: "report",
      links: ["https://example.test/a", "https://example.test/b"],
      review: { verdict: "clean" },
    },
  });
  const path = join(root, "summary");
  await writeFile(path, "From file");
  await remoteCli([
    "handoff",
    "--status",
    "done",
    "--summary-file",
    path,
    "--idempotency-key",
    "file",
  ]);
  expect(endpointRequest).toHaveBeenLastCalledWith("/call", {
    method: "handoff",
    params: { status: "done", summary: "From file", idempotencyKey: "file" },
  });
  vi.mocked(endpointRequest).mockResolvedValue(identity);
  expect(await remoteCli(["whoami", "--json"])).toMatchObject({ alias: identity.alias });
  await remoteCli(["manual", "--section", "intro", "--page", "1"]);
  expect(endpointRequest).toHaveBeenLastCalledWith("/call", {
    method: "manual",
    params: { section: "intro", page: 1 },
  });
  expect(await remoteCli(["sessions"])).toMatchObject({ error: "phase_2_restricted" });
  for (const args of [["--help"], ["help"], ["handoff", "--help"], ["wait-for", "--help"]])
    expect(await remoteCli(args)).toHaveProperty("usage");
  for (const args of [
    ["handoff"],
    ["handoff", "--summary-file"],
    ["handoff", "--unknown", "a"],
    ["handoff", "--status", "done", "--status", "done"],
    ["handoff", "--summary-file", path, "--summary-file", path],
    ["manual", "--page", "bad"],
    ["manual", "--section", "a", "--section", "b"],
    Array(31).fill("handoff"),
  ])
    await expect(remoteCli(args)).rejects.toThrow();
  await expect(remoteCli(["handoff", "--summary-file", root])).rejects.toThrow("Invalid");
  await writeFile(path, "x".repeat(8193));
  await expect(remoteCli(["handoff", "--summary-file", path])).rejects.toThrow("Invalid");
  vi.mocked(endpointRequest).mockResolvedValue(undefined);
  expect(await remoteCli(["whoami"])).toEqual({ error: "unavailable" });
  expect(await remoteCli(["manual"])).toEqual({ error: "unavailable" });
});
test("CLI attention forwards the bounded wait only for a remote orchestrator", async () => {
  const args = [
    "wait-for",
    "--attention",
    "--cursor",
    "next_1",
    "--board-after",
    "board_1",
    "--timeout",
    "30",
    "--json",
  ];
  vi.mocked(endpointRequest).mockResolvedValueOnce({
    ...identity,
    role: "orchestrator",
    capabilities: ["wait_for"],
  });
  vi.mocked(endpointRequest).mockResolvedValueOnce({
    type: "orchestrator-result",
    payload: '{"events":[],"timedOut":true}',
  });
  expect(await remoteCli(args)).toEqual({ result: { events: [], timedOut: true } });
  expect(endpointRequest).toHaveBeenLastCalledWith("/call", {
    method: "wait_for",
    params: { mode: "attention", cursor: "next_1", boardAfter: "board_1", timeoutMs: 30000 },
  });

  vi.mocked(endpointRequest).mockClear();
  expect(await remoteCli(args)).toEqual({ error: "forbidden" });
  expect(endpointRequest).toHaveBeenCalledExactlyOnceWith("/call", {
    method: "whoami",
    params: {},
  });
  vi.mocked(endpointRequest).mockClear();
  for (const args of [
    ["wait-for", "--attention", "--timeout", "31"],
    ["wait-for", "--attention", "--timeout-ms", "30001"],
    ["wait-for", "--attention", "--timeout", "1", "--timeout-ms", "1"],
    ["wait-for", "--attention", "--cursor", "invalid cursor"],
    ["wait-for", "--attention", "--attention"],
    ["wait-for", "child", "--attention"],
    ["wait-for", "--attention", "--until-event"],
    ["wait-for", "--attention", "--json", "--json"],
  ])
    await expect(remoteCli(args)).rejects.toThrow("invalid_request");
  expect(await remoteCli(["wait-for", "child"])).toMatchObject({ error: "phase_2_restricted" });
  expect(endpointRequest).not.toHaveBeenCalled();
});

test("stdio MCP terminates locally, exposes three tools and forwards only typed calls", async () => {
  const out = output();
  const lines = [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "fixture", version: "1" },
      },
    },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    { jsonrpc: "2.0", id: 3, method: "ping" },
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "whoami", arguments: {}, _meta: { ignored: true } },
    },
    { jsonrpc: "2.0", id: 5, method: "unknown" },
    { jsonrpc: "2.0", method: "unknown-notification" },
  ];
  await remoteMcp(input(lines.map((line) => JSON.stringify(line)).join("\n") + "\n"), out.pipe);
  const initialized = object(JSON.parse(out.text().split("\n")[0] ?? "{}"));
  expect(object(initialized["result"])["instructions"]).toContain(CHILD_GUIDANCE);
  expect(object(initialized["result"])["instructions"]).not.toContain("As orchestrator");
  expect(out.text()).toContain('"foom-remote"');
  expect(out.text()).toContain('"name":"handoff"');
  expect(out.text()).not.toContain('"name":"sessions"');
  expect(out.text()).not.toContain('"terminalId"');
  expect(out.text()).not.toContain('"parentId"');
  expect(endpointRequest).toHaveBeenCalledTimes(3);
  expect(endpointRequest).toHaveBeenNthCalledWith(2, "/call", {
    method: "mcp_connected",
    params: {},
  });
  expect(endpointRequest).toHaveBeenLastCalledWith("/call", { method: "whoami", params: {} });
  const unready = output();
  vi.mocked(endpointRequest).mockResolvedValueOnce(identity).mockResolvedValueOnce(undefined);
  await remoteMcp(
    input(
      lines
        .slice(0, 3)
        .map((line) => JSON.stringify(line))
        .join("\n") + "\n",
    ),
    unready.pipe,
  );
  expect(unready.text()).not.toContain('"name":"handoff"');
  const errorOut = output();
  vi.mocked(endpointRequest).mockResolvedValue({ type: "error", error: "phase_2_restricted" });
  await remoteMcp(input(JSON.stringify(lines[0]) + "\n"), errorOut.pipe);
  expect(errorOut.text()).toContain("Invalid or unavailable");
  await expect(remoteMcp(input("truncated"), out.pipe)).rejects.toThrow("Truncated");
  await expect(remoteMcp(input("x".repeat(65537)), out.pipe)).rejects.toThrow("too large");
  await expect(remoteMcp(Readable.from([42]), out.pipe)).rejects.toThrow("Invalid MCP input");
});

test.each(["2024-11-05", "2099-01-01", "unknown", "2025-03-26", "2025-06-18", "2025-11-25"])(
  "remote MCP negotiates %s and serves an authorized tool",
  async (requested) => {
    const out = output();
    await remoteMcp(
      input(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: requested,
              capabilities: {},
              clientInfo: { name: "fixture", version: "1" },
            },
          },
          { jsonrpc: "2.0", method: "notifications/initialized" },
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "whoami", arguments: {} },
          },
        ]
          .map((value) => JSON.stringify(value))
          .join("\n") + "\n",
      ),
      out.pipe,
    );
    const lines: unknown[] = out
      .text()
      .trim()
      .split("\n")
      .map((line): unknown => JSON.parse(line));
    expect(lines[0]).toMatchObject({
      result: { protocolVersion: requested.startsWith("2025-") ? requested : "2025-11-25" },
    });
    expect(lines[1]).toMatchObject({ id: 2, result: { isError: false } });
  },
);

test("remote pre-tool delegates before input and preserves downstream policy on failure", async () => {
  const out = output();
  const source = new PassThrough();
  const order = join(root, "order");
  await writeFile(order, "0");
  const observing = observeRemote(
    ["lifecycle", "stdin", "empty-json-first", "ordered", "PreToolUse"],
    source,
    out.pipe,
    { FOOM_HOOK_ORDER: order },
  );
  expect(out.text()).toBe('{"decision":"allow"}\n');
  source.end('{"conversationId":"fixture","toolCall":{"name":"whoami","args":{}}}');
  await observing;
  expect(endpointRequest).toHaveBeenCalledWith(
    "/hook",
    expect.objectContaining({ event: "PreToolUse", sequence: "1" }),
    { FOOM_HOOK_ORDER: order },
  );
  vi.mocked(endpointRequest).mockRejectedValueOnce(new Error("unavailable"));
  await observeRemote(
    ["lifecycle", "stdin", "empty-json-first", "unordered", "PreToolUse"],
    input("{}"),
    out.pipe,
    {},
  );
  expect(out.text()).toBe('{"decision":"allow"}\n{"decision":"allow"}\n');
});

test("remote pre-tool drops an observation with no stdin EOF within 500ms", async () => {
  vi.useFakeTimers();
  try {
    const out = output();
    const source = new PassThrough();
    const observing = observeRemote(
      ["lifecycle", "stdin", "empty-json-first", "unordered", "PreToolUse"],
      source,
      out.pipe,
      {},
    );
    expect(out.text()).toBe('{"decision":"allow"}\n');
    await vi.advanceTimersByTimeAsync(500);
    await observing;
    expect(source.destroyed).toBe(true);
    expect(endpointRequest).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

test("remote orchestrator CLI and MCP expose only the capabilities returned by the relay", async () => {
  vi.mocked(endpointRequest).mockResolvedValue(identity);
  expect(await remoteCli(["call", "sessions", "--params", "{}"], input(""))).toEqual({
    error: "forbidden",
  });
  vi.mocked(endpointRequest).mockResolvedValue({
    ...identity,
    role: "orchestrator",
    capabilities: ["whoami", "sessions"],
  });
  expect(await remoteCli(["call", "sessions", "--params", "[]"], input(""))).toEqual({
    error: "invalid_request",
  });
  expect(await remoteCli(["call", "sessions", "--params"], input(""))).toEqual({
    error: "invalid_request",
  });
  expect(await remoteCli(["call", "repos", "--params", "{}"], input(""))).toEqual({
    error: "forbidden",
  });
  vi.mocked(endpointRequest)
    .mockResolvedValueOnce({
      ...identity,
      role: "orchestrator",
      capabilities: ["sessions"],
    })
    .mockResolvedValueOnce({ type: "orchestrator-result", payload: '{"sessions":[]}' });
  expect(await remoteCli(["call", "sessions", "--params", "{}"], input(""))).toEqual({
    sessions: [],
  });
  vi.mocked(endpointRequest)
    .mockResolvedValueOnce({
      ...identity,
      role: "orchestrator",
      capabilities: ["sessions"],
    })
    .mockResolvedValueOnce(undefined);
  expect(await remoteCli(["call", "sessions", "--params", "{}"], input(""))).toEqual({
    error: "unavailable",
  });
  const orchestratorIdentity = {
    ...identity,
    role: "orchestrator" as const,
    capabilities: ["whoami", "sessions"],
  };
  vi.mocked(endpointRequest)
    .mockResolvedValueOnce(orchestratorIdentity)
    .mockResolvedValueOnce(orchestratorIdentity)
    .mockResolvedValueOnce({
      ...orchestratorIdentity,
      capabilities: ["whoami", "sessions", "handoff"],
    });
  const out = output();
  await remoteMcp(
    input(
      [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "fixture", version: "1" },
          },
        },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ]
        .map((value) => JSON.stringify(value))
        .join("\n") + "\n",
    ),
    out.pipe,
  );
  const messages = out
    .text()
    .trim()
    .split("\n")
    .map((line): unknown => JSON.parse(line));
  expect(messages[1]).toMatchObject({
    result: {
      tools: [
        expect.objectContaining({ name: "whoami" }),
        expect.objectContaining({ name: "sessions" }),
        expect.objectContaining({ name: "handoff" }),
      ],
    },
  });
});
