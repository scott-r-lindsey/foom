/** UTF-16 code units. Escaped MCP replies still fit within 64 KiB. */
export const MANUAL_PAGE_SIZE = 4096;

/** Preserve separators so concatenating the pages reconstructs the section. */
export function manualPages(blocks: readonly string[]): string[] | undefined {
  const pages: string[] = [];
  let page = "";
  for (const [index, text] of blocks.entries()) {
    const block = index === blocks.length - 1 ? text : `${text}\n\n`;
    if (page && page.length + block.length > MANUAL_PAGE_SIZE) {
      pages.push(page);
      page = "";
    }

    // Keep ordinary blocks intact. Only oversized blocks need internal breaks.
    let start = 0;
    while (block.length - start > MANUAL_PAGE_SIZE) {
      const limit = start + MANUAL_PAGE_SIZE;
      const lineEnd = block.lastIndexOf("\n", limit - 1);
      let end = lineEnd >= start ? lineEnd + 1 : limit;
      while (end > start && !/\s/u.test(block.charAt(end - 1)) && !/\s/u.test(block.charAt(end)))
        end--;
      if (end === start) return undefined;
      pages.push(block.slice(start, end));
      start = end;
    }
    page += block.slice(start);
  }
  if (page || pages.length === 0) pages.push(page);
  return pages;
}
