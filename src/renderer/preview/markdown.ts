import { renderMarkdown } from "../../shared/preview-markdown";

/** Runs synchronously after the inert JSON source and content element exist. */
export function renderDocument(document: Document): void {
  const source: unknown = JSON.parse(document.getElementById("source")?.textContent ?? "null");
  const content = document.getElementById("content");
  if (typeof source === "string" && content) content.innerHTML = renderMarkdown(source);
}
