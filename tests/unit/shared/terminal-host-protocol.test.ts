import { expect, test } from "vitest";
import { hostRequest, hostResponse } from "../../../src/shared/terminal-host-protocol";
const base = { id: "terminal", request: 1 };
const spec = { command: "bash", args: ["-l", ""], cwd: "/tmp", cols: 80, rows: 24 };
test("validates every request shape, dimensions, arguments and bounded values", () => {
  for (const value of [
    null,
    1,
    {},
    { ...base, id: "" },
    { ...base, id: "a\0b" },
    { ...base, id: "a".repeat(4097) },
    { ...base, request: 0 },
    { ...base, request: 1.5 },
    { ...base, request: Infinity },
    { ...base, type: "unknown" },
  ])
    expect(hostRequest(value)).toBe(false);
  for (const type of ["detach", "kill"]) expect(hostRequest({ ...base, type })).toBe(true);
  expect(hostRequest({ ...base, type: "attach", view: "view" })).toBe(true);
  expect(hostRequest({ ...base, type: "attach", view: null })).toBe(false);
  expect(hostRequest({ ...base, type: "create", spec })).toBe(true);
  expect(hostRequest({ ...base, type: "create", spec: { ...spec, settingsRecipe: true } })).toBe(
    true,
  );
  for (const bad of [
    null,
    {},
    { ...spec, command: 1 },
    { ...spec, cwd: "" },
    { ...spec, args: null },
    { ...spec, args: Array.from({ length: 257 }, () => "a") },
    { ...spec, args: [1] },
    { ...spec, args: ["a\0b"] },
    { ...spec, args: ["a".repeat(65537)] },
    { ...spec, cols: 1 },
    { ...spec, cols: 501 },
    { ...spec, rows: 301 },
    { ...spec, settingsRecipe: 1 },
  ])
    expect(hostRequest({ ...base, type: "create", spec: bad })).toBe(false);
  for (const data of ["", "hello"])
    expect(hostRequest({ ...base, type: "write", data })).toBe(true);
  for (const data of [null, "x".repeat(65537)])
    expect(hostRequest({ ...base, type: "write", data })).toBe(false);
  expect(hostRequest({ ...base, type: "resize", cols: 80, rows: 24 })).toBe(true);
  expect(hostRequest({ ...base, type: "resize", cols: 80, rows: 1 })).toBe(false);
  expect(hostRequest({ ...base, type: "resize", cols: 0, rows: 24 })).toBe(false);
  expect(hostRequest({ ...base, type: "acknowledge", token: "view", count: 8 })).toBe(true);
  expect(hostRequest({ ...base, type: "acknowledge", token: null, count: 8 })).toBe(false);
  expect(hostRequest({ ...base, type: "acknowledge", token: "view", count: -1 })).toBe(false);
  expect(hostRequest({ ...base, type: "tail", lines: 40 })).toBe(true);
  expect(hostRequest({ ...base, type: "tail", lines: 10001 })).toBe(false);
});
test("cursor blink updates carry no PTY bytes and require an attachment token", () => {
  const update = {
    type: "data",
    id: "one",
    view: "view",
    token: "token",
    data: "",
    cursorBlink: false,
  };
  expect(hostResponse(update)).toBe(true);
  expect(hostResponse({ ...update, data: "\x1b[" })).toBe(false);
  expect(hostResponse({ ...update, token: "" })).toBe(false);
  expect(hostResponse({ ...update, cursorBlink: "false" })).toBe(false);
});

test("rejects malformed host replies and events before main uses them", () => {
  for (const value of [
    null,
    {},
    { ...base, type: "unknown" },
    { ...base, id: 4, type: "exit", code: 0 },
  ])
    expect(hostResponse(value)).toBe(false);
  for (const type of ["result", "error"]) {
    expect(hostResponse({ ...base, type, lines: [] })).toBe(true);
    expect(hostResponse({ ...base, type, request: 0, lines: [] })).toBe(false);
  }
  expect(hostResponse({ ...base, type: "error", reason: "unknown-terminal" })).toBe(true);
  expect(hostResponse({ ...base, type: "error", reason: "other" })).toBe(false);
  for (const lines of [null, [1], Array.from({ length: 10001 }, () => "a")])
    expect(hostResponse({ ...base, type: "result", lines })).toBe(false);
  expect(hostResponse({ ...base, type: "data", view: "view", token: "view", data: "" })).toBe(true);
  expect(hostResponse({ ...base, type: "data", view: "view", token: null, data: "" })).toBe(false);
  expect(hostResponse({ ...base, type: "data", view: "view", token: "view", data: null })).toBe(
    false,
  );
  expect(hostResponse({ ...base, type: "exit", code: 0 })).toBe(true);
  expect(hostResponse({ ...base, type: "exit", code: NaN })).toBe(false);
});

test("validates optional agent environment additions", () => {
  for (const env of [undefined, {}, { PATH: "/bin", FOOM_TOKEN: "token" }]) {
    expect(hostRequest({ ...base, type: "create", spec: { ...spec, env } })).toBe(true);
  }
  for (const env of [null, [], { PATH: 3 }, { "A=B": "bad" }, { PATH: "a\0b" }]) {
    expect(hostRequest({ ...base, type: "create", spec: { ...spec, env } })).toBe(false);
  }
});

test("validates main-owned theme updates and initial colors", () => {
  for (const dark of [true, false]) {
    expect(hostRequest({ ...base, type: "theme", dark })).toBe(true);
    expect(hostRequest({ ...base, type: "create", spec, dark })).toBe(true);
  }
  for (const dark of [null, "dark", 1]) {
    expect(hostRequest({ ...base, type: "theme", dark })).toBe(false);
    expect(hostRequest({ ...base, type: "create", spec, dark })).toBe(false);
  }
  expect(hostRequest({ ...base, type: "theme" })).toBe(false);
});

test("validates every member of activity batches and quiet IDs", () => {
  expect(hostResponse({ type: "activity", entries: [{ id: "one", rate: 0 }] })).toBe(true);
  expect(hostResponse({ type: "quiet", id: "one" })).toBe(true);
  expect(hostResponse({ type: "quiet", id: "" })).toBe(false);
  for (const entries of [
    null,
    [null],
    [{}],
    [{ id: "", rate: 0 }],
    [{ id: "a", rate: "1" }],
    [{ id: "a", rate: NaN }],
    [{ id: "a", rate: Infinity }],
    [{ id: "a", rate: -1 }],
  ])
    expect(hostResponse({ type: "activity", entries })).toBe(false);
});

test("validates complete palettes at the utility-process boundary", async () => {
  const { terminalThemes } = await import("../../../src/shared/terminal-themes");
  for (const type of ["create", "theme"]) {
    expect(hostRequest({ ...base, type, spec, dark: false, theme: terminalThemes.dracula })).toBe(
      true,
    );
    for (const theme of [null, {}, "dracula", { ...terminalThemes.dracula, cursor: "red" }]) {
      expect(hostRequest({ ...base, type, spec, dark: false, theme })).toBe(false);
    }
  }
});

test("validates initial and live cursor preferences at the utility boundary", () => {
  const cursor = { cursorStyle: "bar", cursorBlink: false };
  expect(hostRequest({ ...base, type: "create", spec, cursor })).toBe(true);
  expect(hostRequest({ ...base, type: "cursor", cursor })).toBe(true);
  for (const invalid of [
    null,
    "block",
    {},
    { ...cursor, cursorStyle: "beam" },
    { ...cursor, cursorBlink: 0 },
    { ...cursor, rows: 5 },
  ]) {
    expect(hostRequest({ ...base, type: "create", spec, cursor: invalid })).toBe(false);
    expect(hostRequest({ ...base, type: "cursor", cursor: invalid })).toBe(false);
  }
});

test("validates shell lifecycle opt-in and bounded event data", () => {
  expect(hostRequest({ ...base, type: "create", spec: { ...spec, shellIntegration: true } })).toBe(
    true,
  );
  expect(
    hostRequest({ ...base, type: "create", spec: { ...spec, shellIntegration: "true" } }),
  ).toBe(false);
  for (const state of [
    { phase: "running" },
    { phase: "prompt", exitCode: 0 },
    { phase: "prompt", exitCode: 255 },
  ])
    expect(hostResponse({ id: "t1", type: "shell-state", state })).toBe(true);
  for (const state of [
    null,
    {},
    { phase: "other" },
    { phase: "prompt" },
    { phase: "prompt", exitCode: -1 },
    { phase: "prompt", exitCode: 256 },
    { phase: "prompt", exitCode: "0" },
  ])
    expect(hostResponse({ id: "t1", type: "shell-state", state })).toBe(false);
});

test("validates child input payloads at the utility boundary", () => {
  for (const input of [
    { kind: "prompt", text: "hello" },
    { kind: "keys", keys: ["y", "enter"] },
  ])
    expect(hostRequest({ ...base, type: "child-input", input })).toBe(true);
  for (const input of [
    null,
    { kind: "keys", keys: ["y", "bad"] },
    { kind: "prompt", text: "\x1b" },
  ])
    expect(hostRequest({ ...base, type: "child-input", input })).toBe(false);
});

test("probe screen and complete environment messages validate at the utility boundary", () => {
  expect(hostRequest({ type: "screen", id: "probe", request: 1 })).toBe(true);
  expect(
    hostResponse({ type: "result", id: "probe", request: 1, lines: ["visible"], title: "title" }),
  ).toBe(true);
  expect(hostResponse({ type: "result", id: "probe", request: 1, lines: [], title: 5 })).toBe(
    false,
  );
  expect(
    hostResponse({ type: "result", id: "probe", request: 1, lines: [], title: "x".repeat(4097) }),
  ).toBe(false);
});

test("capture screen dimensions cannot cross the host boundary with invalid runtime values", () => {
  for (const field of ["cols", "rows"]) {
    for (const value of [0, 1001, 1.5, "80", null])
      expect(hostResponse({ ...base, type: "result", lines: [], [field]: value })).toBe(false);
  }
  expect(
    hostResponse({
      ...base,
      type: "result",
      lines: ["screen"],
      title: "title",
      cols: 80,
      rows: 24,
    }),
  ).toBe(true);
});

test("stop acknowledgements validate a boolean at the host boundary", () => {
  for (const signaled of [true, false])
    expect(hostResponse({ ...base, type: "result", lines: [], signaled })).toBe(true);
  for (const signaled of [0, 1, "true", null, {}])
    expect(hostResponse({ ...base, type: "result", lines: [], signaled })).toBe(false);
});

test("the captured image recipient fact remains a boolean at the host boundary", () => {
  for (const imagePaste of [undefined, true, false])
    expect(hostRequest({ ...base, type: "create", spec: { ...spec, imagePaste } })).toBe(true);
  for (const imagePaste of [null, 1, "true", {}])
    expect(hostRequest({ ...base, type: "create", spec: { ...spec, imagePaste } })).toBe(false);
});

test("liveness probes require the host ID and a positive safe request number on both boundaries", () => {
  expect(hostRequest({ type: "ping", id: "host", request: 1 })).toBe(true);
  expect(hostResponse({ type: "pong", id: "host", request: 1 })).toBe(true);
  for (const id of [undefined, "", "foreign"]) {
    expect(hostRequest({ type: "ping", id, request: 1 })).toBe(false);
    expect(hostResponse({ type: "pong", id, request: 1 })).toBe(false);
  }
  for (const request of [undefined, "1", 0, -1, 1.5, Infinity]) {
    expect(hostRequest({ type: "ping", id: "host", request })).toBe(false);
    expect(hostResponse({ type: "pong", id: "host", request })).toBe(false);
  }
});
