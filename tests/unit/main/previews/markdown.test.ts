import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { JSDOM } from "jsdom";
import { afterEach, expect, test, vi } from "vitest";
import {
  decisionMarkdownPage,
  markdownAsset,
  markdownPage,
} from "../../../../src/main/previews/markdown";
import {
  MAX_DECISION_MARKDOWN_HTML_BYTES,
  MAX_MARKDOWN_BYTES,
  segmentsFor,
} from "../../../../src/main/previews/policy";

const thread = vi.hoisted(() => ({
  start: vi.fn<(entry: string, options: unknown) => void>(),
  post: vi.fn<(value: unknown) => void>(),
  data: undefined as unknown,
  port: true,
  events: undefined as EventEmitter | undefined,
  terminate: vi.fn(() => Promise.resolve(0)),
}));
vi.mock("node:worker_threads", () => ({
  Worker: class extends EventEmitter {
    constructor(entry: string, options: unknown) {
      super();
      thread.start(entry, options);
      thread.events = this;
    }
    terminate = thread.terminate;
  },
  get workerData() {
    return thread.data;
  },
  get parentPort() {
    return thread.port ? { postMessage: thread.post } : null;
  },
}));

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

test("embeds arbitrary source as inert JSON without closing the script", () => {
  const source = "</script><script>window.__pwned=true</script>\n<&\u2028";
  const html = markdownPage(source);
  const document = new JSDOM(html).window.document;
  expect(document.scripts).toHaveLength(2);
  expect(document.getElementById("source")?.textContent).not.toContain("<");
  expect(JSON.parse(document.getElementById("source")?.textContent ?? "")).toBe(source);
  expect(document.querySelector("script[src]")?.getAttribute("src")).toBe("/__foom__/markdown.js");
});

test("wraps the worker's inert output as a script-free document and disposes the worker", async () => {
  const source = "# Review this draft\n\n<script>window.__pwned = true</script>";
  const result = decisionMarkdownPage(source, new AbortController().signal);
  expect(thread.start).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/markdown-worker\.js$/),
    {
      workerData: source,
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16 },
    },
  );
  thread.events?.emit("message", "<h1>Review this draft</h1><p>&lt;script&gt;</p>");
  const document = new JSDOM((await result) ?? "").window.document;
  expect(document.querySelector("#content h1")?.textContent).toBe("Review this draft");
  expect(document.querySelector("#content")?.textContent).toContain("<script>");
  expect(document.scripts).toHaveLength(0);
  expect(thread.terminate).toHaveBeenCalledOnce();
});

test("terminates a stalled worker at its deadline and ignores late output", async () => {
  vi.useFakeTimers();
  const signal = new AbortController().signal;
  const stalled = decisionMarkdownPage("# Stalled", signal);
  const expiredWorker = thread.events;
  await vi.advanceTimersByTimeAsync(1999);
  expect(thread.terminate).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await expect(stalled).resolves.toBeNull();
  expiredWorker?.emit("message", "<h1>Too late</h1>");
  expect(thread.terminate).toHaveBeenCalledOnce();

  const later = decisionMarkdownPage("# Later", signal);
  thread.events?.emit("message", "<h1>Later</h1>");
  await expect(later).resolves.toContain("<h1>Later</h1>");
  expect(vi.getTimerCount()).toBe(0);
});

test("refuses oversized replies and stops work when the capture is aborted", async () => {
  const controller = new AbortController();
  const oversized = decisionMarkdownPage("Preview", controller.signal);
  thread.events?.emit("message", "é".repeat(MAX_DECISION_MARKDOWN_HTML_BYTES / 2));
  await expect(oversized).resolves.toBeNull();

  const cancelled = decisionMarkdownPage("Cancelled", controller.signal);
  controller.abort();
  await expect(cancelled).resolves.toBeNull();
  await expect(decisionMarkdownPage("Already aborted", controller.signal)).resolves.toBeNull();
  expect(thread.start).toHaveBeenCalledTimes(2);
  expect(thread.terminate).toHaveBeenCalledTimes(2);
});

test("refuses worker startup and runtime errors", async () => {
  const signal = new AbortController().signal;
  thread.start.mockImplementationOnce(() => {
    throw new Error("Worker unavailable");
  });
  await expect(decisionMarkdownPage("Startup error", signal)).resolves.toBeNull();

  thread.terminate.mockRejectedValueOnce(new Error("Worker already gone"));
  const failed = decisionMarkdownPage("Runtime error", signal);
  thread.events?.emit("error", new Error("Worker ran out of memory"));
  await expect(failed).resolves.toBeNull();
  expect(thread.terminate).toHaveBeenCalledOnce();
});

test("the worker refuses oversized input and output before posting and escapes raw HTML", async () => {
  for (const [source, output] of [
    ["# Review\n\n<script>alert(1)</script>", expect.stringContaining("&lt;script&gt;")],
    ["x".repeat(MAX_MARKDOWN_BYTES + 1), null],
    [`\`\`\`\n${"&".repeat(900_000)}\n\`\`\``, null],
  ]) {
    vi.resetModules();
    thread.data = source;
    await import("../../../../src/main/previews/markdown-worker");
    expect(thread.post).toHaveBeenLastCalledWith(output);
  }
  vi.resetModules();
  thread.port = false;
  thread.post.mockClear();
  await import("../../../../src/main/previews/markdown-worker");
  expect(thread.post).not.toHaveBeenCalled();
});

test("serves only exact bundled preview assets and reserves their namespace", () => {
  const read = vi.spyOn(fs, "readFileSync").mockReturnValue(Buffer.from("bundle"));
  for (const name of ["markdown.js", "markdown.css", "geist.ttf", "geist-mono.ttf"]) {
    const asset = markdownAsset(`foom-preview://id/__foom__/${name}`, "foom-preview://id");
    expect(asset?.body.toString()).toBe("bundle");
    expect(read.mock.lastCall?.[0]).toBe(path.resolve("src/preview", name));
  }
  for (const url of [
    "foom-preview://other/__foom__/markdown.js",
    "foom-preview://id/__foom__/other.js",
    "foom-preview://id/__foom__/%6darkdown.js",
  ]) {
    expect(markdownAsset(url, "foom-preview://id")).toBeUndefined();
  }
  for (const name of ["__foom__", "%5f_foom__", "__FOOM__"]) {
    expect(segmentsFor(`/assets/${name}/markdown.js`)).toEqual({ error: "reserved" });
  }
});
