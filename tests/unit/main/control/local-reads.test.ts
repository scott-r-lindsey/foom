import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { test, expect, vi } from "vitest";
import { ControlService } from "../../../../src/main/control/service";
import { Operations } from "../../../../src/main/control/operations";
import type { LocalRead } from "../../../../src/shared/terminal-host-local-policy";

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

test("refuses a foreign launch or control instance and never follows terminal ID reuse", () => {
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
    expect(read({ ...request, launch: wrong }).status).toBe(503);
  for (const extra of [
    { version: 2 },
    { instanceId: service.instanceId },
    { role: "agent" },
    { params: { force: true } },
  ])
    expect(read({ ...request, input: { ...request.input, ...extra } }).status).toBe(400);
  expect(read(request)).toMatchObject({
    status: 200,
    body: { result: { role: "orchestrator", capabilities: ["whoami", "sessions", "manual"] } },
  });
  service.setRole(launch.id, "agent");
  expect(read(request)).toMatchObject({ body: { result: { role: "agent" } } });
  grant.dispose();
  const replacement = service.prepare(tmpdir(), tmpdir());
  replacement.bind(launch.id);
  expect(read(request).status).toBe(503);
});

test("validates protocol fields and tool arguments without invoking actions or marking children read", () => {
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
    expect(rpc("tools/call", { name: method }).status).toBe(403);
    expect(read({ ...request, input: { ...request.input, method } }).status).toBe(403);
  }
  expect(call).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
  expect(rpc("tools/call", { name: "whoami", arguments: { role: "orchestrator" } }).status).toBe(
    400,
  );
  expect(rpc("tools/call", { name: "whoami", task: {} }).status).toBe(400);
  expect(
    rpc("tools/call", { name: "sessions", arguments: { limit: 1 }, extension: 1 }),
  ).toMatchObject({ status: 200, body: { result: { structuredContent: { sessions: [] } } } });
  expect(rpc("tools/list", { cursor: 1 }).status).toBe(400);
  expect(rpc("ping", {}, null).status).toBe(400);
  expect(rpc("ping", {}, "x".repeat(201)).status).toBe(400);
  expect(rpc("ping", {}, 1)).toMatchObject({ status: 200, body: { result: {} } });
  expect(rpc("initialize", { clientInfo: {}, capabilities: {} }).status).toBe(400);
  expect(rpc("server/discover")).toMatchObject({ body: { error: { code: -32601 } } });
  expect(
    read({ launch, adapter: "mcp", input: { jsonrpc: "2.0", method: "notifications/test" } }),
  ).toEqual({ status: 202 });
  dispatch.mockImplementationOnce(() => {
    throw new Error("private");
  });
  expect(read(request)).toEqual({ status: 503, body: { error: "unavailable" } });
  dispatch.mockImplementationOnce(() => {
    service.setRole("one", "agent");
    return {};
  });
  expect(read(request).status).toBe(503);
});
