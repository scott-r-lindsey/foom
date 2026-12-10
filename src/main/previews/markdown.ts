import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { MAX_DECISION_MARKDOWN_HTML_BYTES, pathnameFor } from "./policy";

const DECISION_MARKDOWN_DEADLINE_MS = 2000;

const assets = new Map([
  ["/__foom__/markdown.js", "text/javascript; charset=utf-8"],
  ["/__foom__/markdown.css", "text/css; charset=utf-8"],
  ["/__foom__/geist.ttf", "font/ttf"],
  ["/__foom__/geist-mono.ttf", "font/ttf"],
]);

/** Only called by the isolated preview session handler, never the board protocol. */
export function markdownAsset(
  url: string,
  origin: string,
): { body: Buffer; type: string } | undefined {
  const parsed = pathnameFor(url, origin);
  if (!("pathname" in parsed)) return;
  const type = assets.get(parsed.pathname);
  if (!type) return;
  return {
    body: fs.readFileSync(path.join(__dirname, "../../preview", path.basename(parsed.pathname))),
    type,
  };
}

const pageStart =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Markdown preview</title><link rel="stylesheet" href="/__foom__/markdown.css"></head><body>';

export function markdownPage(source: string): string {
  const json = JSON.stringify(source).replace(/</g, "\\u003c");
  return `${pageStart}<main id="content"></main><script id="source" type="application/json">${json}</script><script src="/__foom__/markdown.js"></script></body></html>`;
}

export function decisionMarkdownPage(source: string, signal: AbortSignal): Promise<string | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise<string | null>((resolve) => {
    const worker = new Worker(path.join(__dirname, "markdown-worker.js"), {
      workerData: source,
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16 },
    });
    let settled = false;
    const cancel = () => {
      finish(null);
    };
    const timer = setTimeout(cancel, DECISION_MARKDOWN_DEADLINE_MS);
    function finish(body: unknown) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      void worker.terminate().catch(() => {});
      const html =
        typeof body === "string"
          ? `${pageStart}<main id="content">${body}</main></body></html>`
          : null;
      resolve(
        html !== null && Buffer.byteLength(html) <= MAX_DECISION_MARKDOWN_HTML_BYTES ? html : null,
      );
    }
    signal.addEventListener("abort", cancel, { once: true });
    worker.once("error", cancel);
    worker.once("exit", cancel);
    worker.once("message", finish);
  }).catch(() => null);
}
