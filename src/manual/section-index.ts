/** The manual's stable section IDs are the only section identity source. */
export function sectionIndex(document: Document) {
  return Array.from(document.querySelectorAll<HTMLElement>("main section[id]"), (section) => {
    // NodeFilter.SHOW_TEXT's constant value also works in the build's DOM,
    // without requiring a browser global in the build process.
    const walker = document.createTreeWalker(section, 4);
    const paragraphs: string[] = [];
    let block: Element | null = null;
    let text = "";
    const flush = () => {
      if (text) paragraphs.push(block?.localName === "pre" ? text : text.trim());
      text = "";
    };
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const content = node.textContent;
      const pre = node.parentElement?.closest("pre");
      if (!content || (!pre && !content.trim())) continue;
      const next = pre ?? node.parentElement?.closest("h2, h3, h4, p, li, dt, dd, tr") ?? section;
      if (next !== block) flush();
      block = next;
      text += pre ? content : ` ${content.replace(/\s+/gu, " ").trim()}`;
    }
    flush();
    return {
      id: section.id,
      heading: section.querySelector("h2")?.textContent ?? "",
      paragraphs,
    };
  });
}

export function searchSections(index: ReturnType<typeof sectionIndex>, query: string) {
  const term = query.trim().toLowerCase();
  if (!term) return [];
  return index.flatMap((section) => {
    const text = section.paragraphs.join(" ").replace(/\s+/gu, " ");
    const position = text.toLowerCase().indexOf(term);
    if (position < 0 && !section.heading.toLowerCase().includes(term)) return [];
    const start = Math.max(0, position - 45);
    const end = Math.min(text.length, Math.max(0, position) + term.length + 100);
    return [
      {
        ...section,
        excerpt: `${start ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`,
      },
    ];
  });
}
