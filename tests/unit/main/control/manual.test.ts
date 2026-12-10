import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import { bundledManual, Manual, ManualSectionError } from "../../../../src/main/control/manual";
import { MANUAL_PAGE_SIZE, manualPages } from "../../../../src/shared/manual-pages";
import { sectionIndex } from "../../../../src/manual/section-index";

vi.mock("node:fs", async (original) => ({ ...(await original<object>()), readFileSync: vi.fn() }));
afterEach(() => vi.resetAllMocks());
const index = [{ id: "start", heading: "Start", paragraphs: ["Start", "Foom works offline."] }];

it("lists IDs, titles and summaries and reads the section without authority", () => {
  const manual = new Manual(index);
  expect(manual.read({})).toEqual({
    sections: [{ id: "start", title: "Start", summary: "Foom works offline." }],
  });
  expect(manual.read({ section: "start" })).toEqual({
    id: "start",
    title: "Start",
    text: "Start\n\nFoom works offline.",
    page: 0,
  });
  expect(() => manual.read({ section: "../secret" })).toThrow(ManualSectionError);
  try {
    manual.read({ section: "unknown" });
  } catch (error) {
    expect(error).toMatchObject({ code: "invalid_request", validIds: ["start"] });
  }
});

it.each([
  null,
  [],
  { path: "/secret" },
  { section: 5 },
  { section: "" },
  { section: "x".repeat(201) },
  { page: 0 },
  { section: "start", page: null },
  { section: "start", page: -1 },
  { section: "start", page: -0 },
  { section: "start", page: 0.5 },
  { section: "start", page: "1" },
  { section: "start", page: Number.MAX_SAFE_INTEGER + 1 },
  { section: "start", page: 1 },
])("rejects invalid arguments %j", (input) => {
  expect(() => new Manual(index).read(input)).toThrow("invalid_request");
});

it("returns a whole section when it fits and otherwise continues between paragraphs", () => {
  const paragraphs = ["Long", "word ".repeat(699) + "🚀", "second ".repeat(500) + "end", "Last."];
  const manual = new Manual([{ id: "long", heading: "Long", paragraphs }]);
  const first = manual.read({ section: "long" });
  if (!("text" in first)) throw new Error("Expected section");
  expect(first).toMatchObject({ text: paragraphs.slice(0, 2).join("\n\n") + "\n\n", nextPage: 1 });
  const second = manual.read({ section: "long", page: first.nextPage });
  if (!("text" in second)) throw new Error("Expected section");
  expect(second).toEqual({
    id: "long",
    title: "Long",
    text: paragraphs.slice(2).join("\n\n"),
    page: 1,
  });
  for (const result of [first, second]) {
    expect(result.text.length).toBeLessThanOrEqual(MANUAL_PAGE_SIZE);
    const content = JSON.stringify(result);
    expect(
      Buffer.byteLength(
        JSON.stringify({ content: [{ type: "text", text: content }], structuredContent: result }),
      ),
    ).toBeLessThan(65536);
  }
  expect(first.text + second.text).toBe(paragraphs.join("\n\n"));
  expect(() => manual.read({ section: "long", page: 2 })).toThrow("invalid_request");
  expect(
    new Manual([{ id: "empty", heading: "Empty", paragraphs: [] }]).read({ section: "empty" }),
  ).toMatchObject({ text: "", page: 0 });
});

function readPages(manual: Manual, section: string): string[] {
  const pages: string[] = [];
  let page: number | undefined = 0;
  do {
    const result = manual.read({ section, page });
    if (!("text" in result)) throw new Error("Expected a manual page");
    expect(result.page).toBe(page);
    expect(result.text.length).toBeGreaterThan(0);
    expect(result.text.length).toBeLessThanOrEqual(MANUAL_PAGE_SIZE);
    pages.push(result.text);
    page = result.nextPage;
  } while (page !== undefined);
  return pages;
}

it("paginates a 5000-unit block and keeps short bundled sections available", () => {
  const block = "word ".repeat(999) + "token";
  const long = { id: "long", heading: "Long", paragraphs: [block] };
  vi.mocked(readFileSync).mockReturnValue(JSON.stringify([long, ...index]));
  const bundled = bundledManual();
  expect(bundled.read({}).sections?.map(({ id }) => id)).toEqual(["long", "start"]);
  expect(bundled.read({ section: "start" })).toMatchObject({
    text: "Start\n\nFoom works offline.",
  });
  for (const manual of [bundled, new Manual([long])]) {
    const pages = readPages(manual, "long");
    expect(pages).toEqual(["word ".repeat(819), "word ".repeat(180) + "token"]);
    expect(pages.join("")).toBe(block);
  }
});

it("keeps the original line breaks and indentation through preformatted page splits", () => {
  const lines = "  foom whoami --json\n    foom manual\n".repeat(160);
  const block = `${lines}    foom <manual>\n  `;
  const dom = new JSDOM(
    `<main><section id="pre"><h2>Commands</h2><pre><code>${lines}<em>    foom &lt;manual&gt;</em>\n  </code></pre><p>End.</p></section></main>`,
  );
  const sections = sectionIndex(dom.window.document);
  expect(sections[0]?.paragraphs).toEqual(["Commands", block, "End."]);
  const pages = readPages(new Manual(sections), "pre");
  expect(pages.length).toBeGreaterThan(2);
  expect(pages[1]?.startsWith("  foom")).toBe(true);
  expect(pages[1]).toMatch(/\n$/u);
  expect(pages.join("")).toBe(`Commands\n\n${block}\n\nEnd.`);
  dom.window.close();
});

it("rejects a token that cannot fit and preserves the longest valid token", () => {
  const token = "🚀".repeat(MANUAL_PAGE_SIZE / 2);
  expect(manualPages([token, "end"])).toEqual([token, "\n\nend"]);
  expect(manualPages([`prefix\n${token}x end`])).toBeUndefined();
  const manual = new Manual([
    { id: "invalid", heading: "Invalid", paragraphs: [token + "x"] },
    ...index,
  ]);
  expect(() => manual.read({ section: "invalid" })).toThrow("unavailable");
  expect(manual.read({ section: "start" })).toMatchObject({ text: "Start\n\nFoom works offline." });
});

it("uses exactly the search extractor's index and the fixed native bundle path", () => {
  const document = new JSDOM(
    '<main><section id="one"><h2>One</h2><p>First section.</p></section><section id="two"><h2>Two</h2><p>Second section.</p></section></main>',
  );
  const sections = sectionIndex(document.window.document);
  vi.mocked(readFileSync).mockReturnValue(JSON.stringify(sections));
  const manual = bundledManual();
  expect(readFileSync).toHaveBeenCalledWith(
    expect.stringMatching(/[\\/]manual[\\/]sections\.json$/),
    "utf8",
  );
  expect(manual.read({}).sections?.map((section) => section.id)).toEqual(
    sections.map((section) => section.id),
  );
  for (const section of sections)
    expect(manual.read({ section: section.id })).toMatchObject({
      text: section.paragraphs.join("\n\n"),
      title: section.heading,
    });
  document.window.close();
});

it.each([
  {},
  Array(101).fill(index[0]),
  [{ id: 3, heading: "H", paragraphs: ["T"] }],
  [{ id: "x".repeat(201), heading: "H", paragraphs: ["T"] }],
  [{ id: "x", heading: 3, paragraphs: ["T"] }],
  [{ id: "x", heading: "H".repeat(201), paragraphs: ["T"] }],
  [{ id: "x", heading: "H", paragraphs: 3 }],
  [{ id: "x", heading: "H", paragraphs: [8] }],
  [{ id: "x", heading: "H", paragraphs: Array(257).fill("T".repeat(MANUAL_PAGE_SIZE - 2)) }],
])("refuses an invalid bundled index", (index) => {
  vi.mocked(readFileSync).mockReturnValue(JSON.stringify(index));
  expect(bundledManual).toThrow("unavailable");
});

it("publishes the complete bundled orchestrator playbook through paginated manual reads", async () => {
  const fs = await vi.importActual<{ readFileSync: typeof readFileSync }>("node:fs");
  const dom = new JSDOM(fs.readFileSync("src/manual/manual.html", "utf8"));
  expect(dom.window.document.querySelectorAll("main > section")).toHaveLength(16);
  expect(dom.window.document.querySelectorAll("section section")).toHaveLength(0);
  const sections = sectionIndex(dom.window.document);
  vi.mocked(readFileSync).mockReturnValue(JSON.stringify(sections));
  const manual = bundledManual();
  expect(manual.read({}).sections).toContainEqual(
    expect.objectContaining({ id: "orchestrator-playbook", title: "Orchestrator playbook" }),
  );
  let text = "";
  let page = 0;
  for (;;) {
    const result = manual.read({ section: "orchestrator-playbook", page });
    if (!("text" in result)) throw new Error("Expected playbook page");
    text += result.text;
    if (!("nextPage" in result)) break;
    page = result.nextPage;
  }
  expect(page).toBeGreaterThan(0);
  expect(text).toBe(
    sections.find(({ id }) => id === "orchestrator-playbook")?.paragraphs.join("\n\n"),
  );
  for (const phrase of [
    'wait_for({mode: "attention", timeoutMs: 25000})',
    "follows all your children and reviewers",
    "foom wait-for --attention --timeout 25 --json",
    "foreground blocking shell call",
    "Foom preserves read cursors when it restores ownership",
    "unreadHandoffs",
    "foom wait-for --until handoff --timeout 25 --json",
    "orchestrator owns CI",
    "check whether its child is still running",
    "Verify each handoff against the diff or checks",
    "Pull the default checkout",
  ])
    expect(text).toContain(phrase);
  dom.window.close();
});
