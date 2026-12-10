import { interfaceThemes } from "../../../src/shared/interface-themes";
import { malformedValues, withUndeclaredFields } from "./malformed-values";
import { dialog, theme } from "./preload-fixtures";
import { beforeEach, expect, test, vi } from "vitest";
import type { ConfirmationWindowApi, DialogRequest } from "../../../src/shared/confirmation";
const mock = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn<(name: string, api: ConfirmationWindowApi) => void>(),
  on: vi.fn<(channel: string, listener: (event: unknown, ...values: unknown[]) => void) => void>(),
  send: vi.fn(),
}));
vi.mock("electron", () => ({ contextBridge: mock, ipcRenderer: mock }));
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
});
test("buffers main's request before React subscribes and exposes only rendering, size and answer", async () => {
  await import("../../../src/preload/confirmation");
  const api = mock.exposeInMainWorld.mock.calls[0]?.[1];
  if (!api) throw Error("Missing API");
  expect(Object.keys(api)).toEqual(["render", "hideApprovals", "copyPath", "size", "answer"]);
  const listener = mock.on.mock.calls[0]?.[1];
  const request = { id: "one", presented: false, theme, title: "Confirm", accept: "Continue" };
  listener?.({}, request);
  const render = vi.fn<(request: DialogRequest | null) => void>();
  const dispose = api.render(render);
  expect(render).toHaveBeenCalledWith(request);
  listener?.({}, null);
  expect(render).toHaveBeenLastCalledWith(null);
  api.size({ width: 440, height: 240 });
  expect(mock.send).toHaveBeenCalledWith("confirmation:size", { width: 440, height: 240 });
  api.answer("one", false);
  expect(mock.send).toHaveBeenCalledWith("confirmation:answer", "one", false);
  api.hideApprovals();
  expect(mock.send).toHaveBeenCalledWith("confirmation:hide-approvals");
  dispose();
  listener?.({}, request);
  expect(render).toHaveBeenCalledTimes(2);
});

test("rejects malformed structured fields and preserves literal data", async () => {
  vi.resetModules();
  await import("../../../src/preload/confirmation");
  const api = mock.exposeInMainWorld.mock.calls[0]?.[1];
  const listener = mock.on.mock.calls[0]?.[1];
  if (!api || !listener) throw Error("Missing confirmation bridge");
  const render = vi.fn();
  const dispose = api.render(render);
  const valid = {
    presented: true,
    id: "structured",
    theme,
    title: "Confirm",
    accept: "Continue",
    subject: "<img src=x>",
    removals: [
      {
        id: "one",
        branch: "<img src=x>",
        path: "/trees/one",
        changes: "?? file\0",
        pullRequest: { number: 338, state: "MERGED" },
      },
    ],
    quiet: "Global config unchanged",
    cancel: "Not now",
    note: "Replacement",
    glyph: "link",
    arguments: ["--yolo"],
    sections: [
      {
        label: "It can",
        items: ["Create"],
        arguments: true,
        summary: [{ text: "1 file · 6 bytes", title: "Full text" }, { text: "Count" }],
      },
      { label: "Open", items: [] },
    ],
    facts: [
      { label: "Repository", value: "/repo", mono: true },
      { label: "Grants", value: "Read only" },
    ],
    pairing: { code: "ABCD1234", expiresAt: 1234 },
    cleanup: {
      stage: "ready",
      checkingCount: 11,
      fetchedAt: 1000,
      progress: {
        total: 2,
        done: 0,
        stopped: false,
        phase: "remove",
        items: [
          { id: "one", branch: "one", state: "queued", changes: "?? evidence.png\0" },
          { id: "two", branch: "two", state: "queued" },
        ],
      },
    },
  };
  listener({}, valid);
  expect(render).toHaveBeenLastCalledWith(valid);
  const review = { ...valid, cleanup: { ...valid.cleanup, reviewOnly: true } };
  listener({}, review);
  expect(render).toHaveBeenLastCalledWith(review);
  for (const invalid of [
    undefined,
    false,
    1,
    "text",
    { cancel: "Install now" },
    ...[-1, 1.5, Number.NaN, "7"].map((omittedChanges) => ({
      cleanup: { progress: { items: [{ omittedChanges }] } },
    })),
    { cleanup: { progress: { items: [{ changes: 42 }] } } },
    { cleanup: { reviewOnly: false } },
    { cleanup: { progress: { items: [{ changes: "x".repeat(25_051) }] } } },
    { removals: {} },
    { removals: [null] },
    { removals: [{ id: "one", branch: "one", path: "/one", changes: 1 }] },
    ...[
      null,
      {},
      { number: 0, state: "OPEN" },
      { number: 1.5, state: "OPEN" },
      { number: 338, state: "unknown" },
      { number: "338", state: "OPEN" },
    ].map((pullRequest) => ({
      removals: [{ id: "one", branch: "one", path: "/one", changes: "", pullRequest }],
    })),
    { subject: 1 },
    { quiet: null },
    { note: [] },
    { glyph: "remote" },
    { arguments: "--yolo" },
    { arguments: [1] },
    { sections: {} },
    { sections: [null] },
    { sections: [{ label: 1, items: [] }] },
    { sections: [{ label: "Can", items: [1] }] },
    ...[
      null,
      false,
      "summary",
      [1],
      ["old string"],
      [null],
      [{ text: 1 }],
      [{ text: "row", title: 1 }],
      [{ title: "only" }],
    ].map((summary) => ({
      sections: [{ label: "Files", items: [], summary }],
    })),
    { sections: [{ label: "Files", items: [], arguments: "yes" }] },
    { facts: {} },
    { facts: [false] },
    { facts: [{ label: 1, value: "value" }] },
    { facts: [{ label: "Label", value: false }] },
    { facts: [{ label: "Label", value: "value", mono: 1 }] },
    { pairing: null },
    { pairing: { code: 1, expiresAt: 1234 } },
    { pairing: { code: "code", expiresAt: "1234" } },
    { pairing: { code: "code", expiresAt: Number.POSITIVE_INFINITY } },
    { cleanup: { checkingCount: -1 } },
    { cleanup: { fetchedAt: "bad" } },
    { cleanup: { fetchedAt: Number.NaN } },
  ]) {
    listener({}, typeof invalid === "object" ? { ...dialog, ...invalid } : invalid);
    expect(render).toHaveBeenLastCalledWith(null);
  }
  dispose();
});

test("bounds summary text and titles and rejects control and bidi characters", async () => {
  vi.resetModules();
  mock.exposeInMainWorld.mockClear();
  mock.on.mockClear();
  await import("../../../src/preload/confirmation");
  const api = mock.exposeInMainWorld.mock.calls[0]?.[1];
  const listener = mock.on.mock.calls[0]?.[1];
  if (!api || !listener) throw Error("Missing confirmation bridge");
  const render = vi.fn();
  const dispose = api.render(render);
  const request = (line: { text: string; title?: string }) => ({
    ...dialog,
    sections: [{ label: "Command", items: ["Full bytes\nremain reachable\0"], summary: [line] }],
  });
  const valid = request({ text: "·…🌌" + "x".repeat(8188), title: "x".repeat(8192) });
  listener({}, valid);
  expect(render).toHaveBeenLastCalledWith(valid);
  const controls = [
    "\0",
    "\n",
    "\r",
    "\t",
    "\u007f",
    "\u0085",
    "\u2028",
    "\u2029",
    ...Array.from({ length: 5 }, (_, i) => String.fromCodePoint(0x202a + i)),
    ...Array.from({ length: 4 }, (_, i) => String.fromCodePoint(0x2066 + i)),
    "\u200e",
    "\u200f",
  ];
  for (const field of ["text", "title"] as const) {
    for (const value of [
      ...controls.map((control) => `agy${control}exe`),
      "x".repeat(8193),
      "x".repeat(1024 * 1024),
    ]) {
      listener({}, request({ text: "safe", [field]: value }));
      expect(render).toHaveBeenLastCalledWith(null);
    }
  }
  dispose();
});

test("requires the complete dialog, including theme, cleanup, reply and session fields", async () => {
  vi.resetModules();
  mock.on.mockClear();
  mock.exposeInMainWorld.mockClear();
  await import("../../../src/preload/confirmation");
  const api = mock.exposeInMainWorld.mock.calls[0]?.[1];
  const listener = mock.on.mock.calls[0]?.[1];
  if (!api || !listener) throw Error("Missing confirmation bridge");
  const render = vi.fn();
  api.render(render);
  listener({}, dialog);
  expect(render).toHaveBeenLastCalledWith(dialog);
  for (const bad of malformedValues(dialog)) {
    listener({}, bad.value);
    expect(render, bad.path).toHaveBeenLastCalledWith(null);
  }
  for (const bevel of [0, 1, 2, 1.5]) {
    const request = { ...dialog, theme: { ...theme, shape: { ...theme.shape, bevel } } };
    listener({}, request);
    expect(render).toHaveBeenLastCalledWith(bevel === 1.5 ? null : request);
  }
  for (const key of ["id", "presented", "theme", "title", "accept"]) {
    const missing = Object.fromEntries(Object.entries(dialog).filter(([name]) => name !== key));
    listener({}, missing);
    expect(render).toHaveBeenLastCalledWith(null);
  }
  for (const bad of [
    { id: "" },
    { title: "" },
    { accept: "" },
    { theme: {} },
    { cleanup: null },
    { cleanup: {} },
    { cleanup: { ...dialog.cleanup, stage: "unknown" } },
    { theme: { ...theme, base: "unknown" } },
    { theme: { ...theme, version: 3 } },
  ]) {
    listener({}, { ...dialog, ...bad });
    expect(render).toHaveBeenLastCalledWith(null);
  }
  listener(
    {},
    {
      id: "minimal",
      presented: true,
      theme: interfaceThemes["eclipse-light"],
      title: "Confirm",
      accept: "Continue",
    },
  );
  expect(render).toHaveBeenLastCalledWith(expect.objectContaining({ id: "minimal" }));
});

test("publishes only validated confirmation fields, including buffered and live nested content", async () => {
  await import("../../../src/preload/confirmation");
  const api = mock.exposeInMainWorld.mock.calls[0]?.[1];
  const listener = mock.on.mock.calls[0]?.[1];
  if (!api || !listener) throw Error("Missing confirmation bridge");
  const injected = withUndeclaredFields(dialog);
  listener({}, injected);
  const render = vi.fn<(request: DialogRequest | null) => void>();
  api.render(render);
  expect(render).toHaveBeenLastCalledWith(dialog);
  const published = render.mock.lastCall?.[0];
  expect(published).toStrictEqual(dialog);
  expect(published).not.toBe(injected);
  expect(Object.getPrototypeOf(published)).toBe(Object.prototype);
  expect(Object.hasOwn(published ?? {}, "__proto__")).toBe(false);
  listener({}, { ...dialog, worktrees: [{ branch: "merged-branch", changes: {} }] });
  expect(render).toHaveBeenLastCalledWith({ ...dialog, worktrees: [{ branch: "merged-branch" }] });
  listener({}, { ...dialog, worktrees: [{ branch: "merged-branch", reason: {} }] });
  expect(render).toHaveBeenLastCalledWith(null);
  const removal = { ...dialog, discardCount: 300, omittedChanges: 261 };
  listener({}, removal);
  expect(render).toHaveBeenLastCalledWith(removal);
  for (const invalid of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, "2"]) {
    listener({}, { ...removal, discardCount: invalid });
    expect(render).toHaveBeenLastCalledWith(null);
    listener({}, { ...removal, omittedChanges: invalid });
    expect(render).toHaveBeenLastCalledWith(null);
  }
});

test("rebuilds size and selection payloads and drops malformed confirmation answers", async () => {
  await import("../../../src/preload/confirmation");
  const api = mock.exposeInMainWorld.mock.calls[0]?.[1];
  if (!api) throw Error("Missing confirmation bridge");
  const size = { width: 440, height: 240, unexpected: { changes: {} }, ["__proto__"]: {} };
  api.size(size);
  expect(mock.send.mock.lastCall).toStrictEqual(["confirmation:size", { width: 440, height: 240 }]);
  const selected = ["one", "two"];
  Object.defineProperty(selected, "unexpected", { value: {}, enumerable: true });
  api.answer("request", selected);
  expect(mock.send.mock.lastCall).toStrictEqual(["confirmation:answer", "request", ["one", "two"]]);
  expect(mock.send.mock.lastCall?.[2]).not.toBe(selected);
  mock.send.mockClear();
  for (const value of [0, -1, NaN, Infinity]) {
    api.size({ width: value, height: 240 });
    api.size({ width: 440, height: value });
  }
  api.answer("", true);
  for (const selected of [[], [""], ["one", "one"]]) api.answer("request", selected);
  expect(mock.send).not.toHaveBeenCalled();
});

test("cleanup intents are scoped to the presented cleanup request and phase", async () => {
  await import("../../../src/preload/confirmation");
  const api = mock.exposeInMainWorld.mock.calls[0]?.[1];
  const receive = mock.on.mock.calls.find(([channel]) => channel === "confirmation:render")?.[1];
  if (!api || !receive) throw new Error("Missing confirmation bridge");
  const request = { id: "cleanup", theme, title: "Cleanup", accept: "Delete", presented: true };
  const progress = { phase: "remove", total: 1, done: 0, stopped: false, items: [] };
  const cleanup = { stage: "run", progress };
  receive({}, request);
  api.answer("cleanup", "hide");
  receive({}, { ...request, presented: false, cleanup });
  api.answer("cleanup", "hide");
  receive({}, { ...request, cleanup });
  api.answer("stale", "hide");
  api.answer("cleanup", "done");
  api.answer("cleanup", "auto-close");
  expect(mock.send).not.toHaveBeenCalled();
  api.answer("cleanup", "hide");
  receive(
    {},
    { ...request, cleanup: { ...cleanup, progress: { ...progress, phase: "finished" } } },
  );
  api.answer("cleanup", "hide");
  api.answer("cleanup", "done");
  api.answer("cleanup", "auto-close");
  expect(mock.send.mock.calls).toEqual(
    ["hide", "hide", "done", "auto-close"].map((intent) => [
      "confirmation:answer",
      "cleanup",
      intent,
    ]),
  );
});

test("path copies send only pending request/path IDs and validate fixed acknowledgements", async () => {
  await import("../../../src/preload/confirmation");
  const api = mock.exposeInMainWorld.mock.calls[0]?.[1];
  const render = mock.on.mock.calls.find(([channel]) => channel === "confirmation:render")?.[1];
  const result = mock.on.mock.calls.find(
    ([channel]) => channel === "confirmation:copy-result",
  )?.[1];
  if (!api || !render || !result) throw new Error("Missing bridge");
  render(
    {},
    {
      id: "one",
      presented: true,
      theme,
      title: "Remove?",
      accept: "Remove",
      worktreePath: "/tree",
    },
  );
  await expect(api.copyPath("stale", "worktree")).rejects.toThrow("Unable to copy");
  const success = api.copyPath("one", "worktree");
  expect(mock.send).toHaveBeenLastCalledWith("confirmation:copy-path", "one", "worktree", 1);
  // The event signature is variadic in Electron; the mock also models that here.
  const acknowledge = result;
  acknowledge({}, "1", true);
  acknowledge({}, 1, "true");
  acknowledge({}, 1, true);
  await expect(success).resolves.toBeUndefined();
  const failed = api.copyPath("one", "unknown");
  acknowledge({}, 2, false);
  await expect(failed).rejects.toThrow("Unable to copy");
  vi.useFakeTimers();
  const timeout = api.copyPath("one", "worktree");
  const rejected = expect(timeout).rejects.toThrow("Unable to copy");
  await vi.advanceTimersByTimeAsync(3000);
  await rejected;
  vi.useRealTimers();
});

test("validates plugin progress and strips output and main-only capabilities", async () => {
  await import("../../../src/preload/confirmation");
  const api = mock.exposeInMainWorld.mock.calls[0]?.[1];
  const listener = mock.on.mock.calls[0]?.[1];
  if (!api || !listener) throw Error("Missing API");
  const render = vi.fn();
  api.render(render);
  const progress = {
    phase: "failure",
    steps: [{ id: "install", label: "Running agy plugin install", state: "failed" }],
    commands: [
      {
        command: "agy plugin install /fixture",
        title: "agy plugin install /fixture/full",
        exit: 7,
        durationMs: 12,
      },
    ],
    receipt: "Install failed",
    location: "~/.gemini/config/plugins/foom",
  };
  const request = {
    id: "plugin",
    presented: true,
    theme,
    title: "Install plugin",
    accept: "Done",
    pluginSetup: progress,
  };
  listener(
    {},
    {
      ...request,
      pluginFeed: { accept: "injected" },
      pluginSetup: {
        ...progress,
        stdout: "UNTRUSTED",
        commands: [{ ...progress.commands[0], stderr: "UNTRUSTED" }],
      },
    },
  );
  expect(render).toHaveBeenLastCalledWith(request);
  for (const invalid of [
    { ...progress, phase: "approve" },
    { ...progress, steps: [{ id: "arbitrary", label: "X", state: "running" }] },
    { ...progress, commands: [{ command: "x", exit: "0", durationMs: 1 }] },
    { ...progress, commands: [{ command: "x", exit: null, durationMs: -1 }] },
    { ...progress, receipt: "unsafe\ntext" },
    { ...progress, commands: [{ command: "x", title: "unsafe\ntext", exit: 0, durationMs: 1 }] },
  ]) {
    listener({}, { ...request, pluginSetup: invalid });
    expect(render).toHaveBeenLastCalledWith(null);
  }
});

test("approval rows are recursively validated and projected without main capabilities", async () => {
  await import("../../../src/preload/confirmation");
  const api = mock.exposeInMainWorld.mock.calls[0]?.[1];
  const listener = mock.on.mock.calls[0]?.[1];
  if (!api || !listener) throw Error("Missing bridge");
  const receive = vi.fn<(request: DialogRequest | null) => void>();
  api.render(receive);
  const request = {
    id: "queue",
    presented: true,
    theme,
    title: "Approvals",
    accept: "Approve",
    approvals: [
      {
        origin: "Claude · Tile 1 · repo",
        kind: "Authority",
        repeats: 2,
        request: {
          id: "row",
          presented: false,
          theme,
          title: "Grant?",
          accept: "Grant",
          approval: { secret: "must strip" },
        },
      },
    ],
  };
  listener({}, request);
  expect(receive.mock.lastCall?.[0]?.approvals?.[0]?.request).not.toHaveProperty("approval");
  for (const row of [
    { ...request.approvals[0], kind: "unexpected" },
    { ...request.approvals[0], repeats: 0 },
    { ...request.approvals[0], origin: "bad\norigin" },
    { ...request.approvals[0], request: { ...request.approvals[0]?.request, presented: "yes" } },
  ]) {
    listener({}, { ...request, approvals: [row] });
    expect(receive).toHaveBeenLastCalledWith(null);
  }
});

test("buffers and projects only nonnegative safe-integer native geometry revisions", async () => {
  await import("../../../src/preload/confirmation");
  const api = mock.exposeInMainWorld.mock.calls[0]?.[1];
  const listener = mock.on.mock.calls[0]?.[1];
  if (!api || !listener) throw Error("Missing confirmation bridge");
  const receive = vi.fn();
  listener({}, { ...dialog, geometryRevision: 42 });
  api.render(receive);
  expect(receive).toHaveBeenLastCalledWith(expect.objectContaining({ geometryRevision: 42 }));
  for (const geometryRevision of [
    -1,
    1.5,
    NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    "42",
    null,
    {},
  ]) {
    listener({}, { ...dialog, geometryRevision });
    expect(receive).toHaveBeenLastCalledWith(null);
  }
});
