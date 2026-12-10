import { parentPort, workerData } from "node:worker_threads";
import { renderMarkdown } from "../../shared/preview-markdown";
import { MAX_DECISION_MARKDOWN_HTML_BYTES, MAX_MARKDOWN_BYTES } from "./policy";

const source: unknown = workerData;
if (parentPort) {
  const body =
    typeof source === "string" && Buffer.byteLength(source) <= MAX_MARKDOWN_BYTES
      ? renderMarkdown(source)
      : null;
  parentPort.postMessage(
    body !== null && Buffer.byteLength(body) <= MAX_DECISION_MARKDOWN_HTML_BYTES ? body : null,
  );
}
