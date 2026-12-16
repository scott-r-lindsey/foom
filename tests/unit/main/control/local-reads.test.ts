import { ControlError } from "../../../../src/shared/control-validation";
import { ManualSectionError } from "../../../../src/main/control/manual";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { test, expect, vi } from "vitest";
import { ControlService } from "../../../../src/main/control/service";
import { Operations } from "../../../../src/main/control/operations";
import type { LocalRead } from "../../../../src/shared/terminal-host-local-policy";

function failure(text: unknown) {
  return {
    status: 200,
    body: { jsonrpc: "2.0", id: "r", result: { content: [{ type: "text", text }], isError: true } },
  };
}

function fixture() {
  const launch = { epoch: randomUUID(), id: "one", generation: randomUUID() };
  const service = new ControlService(
    new Operations(
      () => Promise.resolve(),
      () => undefined,
    ),
  );
  const grant = service.prepare(tmpdir(), tmpdir(), "orchestrator");
  grant.bind(launch.id);
  const token = grant.env["FOOM_CONTROL_TOKEN"] ?? "";
  const read = service.localReader([{ launch, token }]);
  const input = { method: "whoami", params: {}, instanceId: launch.epoch, version: 1 };
  const request: LocalRead = { launch, input, adapter: "control" };
  const rpc = (method: string, params: unknown = {}, id: unknown = "r") =>
    read({ launch, adapter: "mcp", input: { jsonrpc: "2.0", method, id, params } });
  return { service, grant, launch, token, read, request, rpc };
}

test("refuses a foreign launch or control instance and never follows terminal ID reuse", async () => {
  const { service, launch, token, read, request, grant } = fixture();
  const other = { ...launch, id: "other" };
  expect(() => service.localReader([{ launch: other, token }])).toThrow("unauthorized");
  expect(() =>
    service.localReader([
      { launch, token },
      { launch, token },
    ]),
  ).toThrow("unauthorized");
  expect(() => service.localReader([{ launch, token: "foreign" }])).toThrow("unauthorized");
  for (const wrong of [
    other,
    { ...launch, epoch: randomUUID() },
    { ...launch, generation: randomUUID() },
  ])
    expect((await read({ ...request, launch: wrong })).status).toBe(503);
  for (const extra of [
    { version: 2 },
    { instanceId: service.instanceId },
    { role: "agent" },
    { params: { force: true } },
  ])
    expect((await read({ ...request, input: { ...request.input, ...extra } })).status).toBe(400);
  expect(await read(request)).toMatchObject({
    status: 200,
    body: { result: { role: "orchestrator", capabilities: ["whoami", "sessions", "manual"] } },
  });
  service.setRole(launch.id, "agent");
  expect(await read(request)).toMatchObject({ body: { result: { role: "agent" } } });
  grant.dispose();
  const replacement = service.prepare(tmpdir(), tmpdir());
  replacement.bind(launch.id);
  expect((await read(request)).status).toBe(503);
});

test("validates protocol fields and tool arguments without invoking actions or marking children read", async () => {
  const { service, read, rpc, request, launch } = fixture();
  const call = vi.spyOn(service, "call");
  const dispatch = vi.spyOn(service, "dispatch");
  for (const method of [
    "handoff",
    "launch",
    "operation_status",
    "session_state",
    "release_cli",
    "board_read",
    "future",
  ]) {
    expect(await rpc("tools/call", { name: method })).toEqual(failure("forbidden"));
    expect((await read({ ...request, input: { ...request.input, method } })).status).toBe(403);
  }
  expect(call).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
  expect(await rpc("tools/call", { name: "whoami", arguments: { role: "orchestrator" } })).toEqual(
    failure("invalid_request"),
  );
  expect((await rpc("tools/call", { name: "whoami", arguments: null })).status).toBe(400);
  expect((await rpc("tools/call", {})).status).toBe(400);
  expect((await rpc("tools/call", { name: "whoami", task: {} })).status).toBe(400);
  expect(
    await rpc("tools/call", { name: "sessions", arguments: { limit: 1 }, extension: 1 }),
  ).toMatchObject({ status: 200, body: { result: { structuredContent: { sessions: [] } } } });
  expect((await rpc("tools/list", { cursor: 1 })).status).toBe(400);
  expect((await rpc("ping", {}, null)).status).toBe(400);
  expect((await rpc("ping", {}, "x".repeat(201))).status).toBe(400);
  expect(await rpc("ping", {}, 1)).toMatchObject({ status: 200, body: { result: {} } });
  expect((await rpc("initialize", { clientInfo: {}, capabilities: {} })).status).toBe(400);
  expect(await rpc("server/discover")).toMatchObject({ body: { error: { code: -32601 } } });
  expect(
    await read({ launch, adapter: "mcp", input: { jsonrpc: "2.0", method: "notifications/test" } }),
  ).toEqual({ status: 202 });
  dispatch.mockImplementationOnce(() => {
    throw new Error("private");
  });
  expect(await read(request)).toEqual({ status: 503, body: { error: "unavailable" } });
  dispatch.mockImplementationOnce(() => {
    service.setRole("one", "agent");
    return {};
  });
  expect((await read(request)).status).toBe(503);
});

test("MCP tool errors preserve role guidance and manual ids while authentication stays a transport failure", async () => {
  const { service, rpc } = fixture();
  service.setRole("one", "agent");
  expect(await rpc("tools/call", { name: "operation_status" })).toEqual(
    failure(expect.stringContaining("call whoami to check")),
  );
  const dispatch = vi.spyOn(service, "dispatch");
  dispatch.mockImplementationOnce(() => {
    throw new ManualSectionError(["intro", "usage"]);
  });
  expect(await rpc("tools/call", { name: "manual", arguments: { section: "bad" } })).toEqual(
    failure("invalid_request: valid section ids: intro, usage"),
  );
  dispatch.mockImplementationOnce(() => {
    throw new ControlError("unavailable");
  });
  const unavailable = await rpc("tools/call", { name: "sessions" });
  expect(unavailable).toMatchObject(failure("unavailable: service-unavailable."));
  expect(unavailable.body).toMatchObject({
    result: { structuredContent: { error: "unavailable", reason: "service-unavailable" } },
  });
  dispatch.mockImplementationOnce(() => {
    throw new ControlError("unauthorized");
  });
  expect(await rpc("tools/call", { name: "sessions" })).toEqual({
    status: 503,
    body: { error: "unavailable" },
  });
});
