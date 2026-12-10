import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ControlError, object } from "../../shared/control-validation";
import { manualParams } from "../../shared/control-read-options";

/** UTF-16 code units; JSON escaping still leaves the complete response below 64 KiB. */
export const MANUAL_PAGE_SIZE = 4096;
interface Section {
  id: string;
  heading: string;
  paragraphs: string[];
}

export class ManualSectionError extends ControlError {
  constructor(readonly validIds: readonly string[]) {
    super("invalid_request");
  }
}

/** No repository, session, caller-selected path, network or write capability. */
export class Manual {
  constructor(private readonly sections: readonly Section[]) {}

  read(input: unknown) {
    const { section: id, page = 0 } = manualParams(input);
    if (id === undefined) {
      return {
        sections: this.sections.map((section) => {
          const text = section.paragraphs.slice(1).join(" ");
          const end = text.length <= 160 ? text.length : Math.max(0, text.lastIndexOf(" ", 160));
          return { id: section.id, title: section.heading, summary: text.slice(0, end) };
        }),
      };
    }
    const section = this.sections.find((entry) => entry.id === id);
    if (!section) throw new ManualSectionError(this.sections.map((entry) => entry.id));
    const pages = [""];
    for (const [index, paragraph] of section.paragraphs.entries()) {
      const block = index === section.paragraphs.length - 1 ? paragraph : `${paragraph}\n\n`;
      const last = pages.length - 1;
      const current = pages[last] ?? "";
      if (current.length + block.length <= MANUAL_PAGE_SIZE) pages[last] = current + block;
      else pages.push(block);
    }
    const text = pages[page];
    if (text === undefined) throw new ControlError("invalid_request");
    return {
      id: section.id,
      title: section.heading,
      text,
      page,
      ...(page + 1 < pages.length ? { nextPage: page + 1 } : {}),
    };
  }
}

/** Electron's fs reads this fixed native path through ASAR on all platforms. */
export function bundledManual(): Manual {
  const index: unknown = JSON.parse(
    readFileSync(join(__dirname, "../../manual/sections.json"), "utf8"),
  );
  if (!Array.isArray(index) || index.length > 100)
    throw new ControlError("unavailable", "storage-unavailable");
  const sections = index.map((value: unknown) => {
    const section = object(value);
    const id = section["id"];
    const heading = section["heading"];
    const paragraphs = section["paragraphs"];
    if (
      typeof id !== "string" ||
      id.length > 200 ||
      typeof heading !== "string" ||
      heading.length > 200 ||
      !Array.isArray(paragraphs) ||
      !paragraphs.every(
        (paragraph: unknown): paragraph is string =>
          typeof paragraph === "string" && paragraph.length <= MANUAL_PAGE_SIZE - 2,
      ) ||
      paragraphs.join("\n\n").length > 1_048_576
    )
      throw new ControlError("unavailable", "storage-unavailable");
    return { id, heading, paragraphs };
  });
  return new Manual(sections);
}
