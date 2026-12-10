// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ActionError } from "../../../../src/renderer/board/error-presentation";
import {
  assignDistinctThemeArt,
  ThemeArt,
  ThemeArtContext,
  themeArtChoice,
} from "../../../../src/renderer/board/theme-art";
import { artFixture } from "../../../fixtures/theme-art";

afterEach(cleanup);

test("two regions choose independently and retain their pieces when resized or updated", () => {
  const firstId = "a".repeat(64);
  const secondId = "b".repeat(64);
  const random = vi.spyOn(Math, "random").mockReturnValueOnce(0).mockReturnValueOnce(0.99);
  const regions = (width: number) => (
    <ThemeArtContext value={{ ...artFixture, slots: { ...artFixture.slots } }}>
      <ThemeArt slot="empty" style={{ width }} />
      <ThemeArt slot="empty" className="seam" hidden direction="horizontal" />
      <ThemeArt slot="tile-header" />
      <ThemeArt slot="sidebar" />
    </ThemeArtContext>
  );
  const view = render(regions(50));
  const elements = view.container.querySelectorAll<HTMLElement>("[data-theme-art]");
  expect(elements).toHaveLength(4);
  expect(elements[0]?.style.backgroundImage).toContain(firstId);
  expect(elements[0]?.style.backgroundPosition).toBe("left top");
  expect(elements[0]?.style.backgroundRepeat).toBe("repeat");
  expect(elements[0]?.style.mixBlendMode).toBe("multiply");
  expect(elements[1]?.style.backgroundImage).toContain(secondId);
  expect(elements[1]?.style.backgroundSize).toBe("cover");
  expect(elements[1]?.style.backgroundRepeat).toBe("no-repeat");
  expect(elements[1]?.classList.contains("seam")).toBe(true);
  expect(elements[1]?.hidden).toBe(true);
  random.mockClear();
  view.rerender(regions(250));
  expect(elements[0]?.style.width).toBe("250px");
  expect(elements[0]?.style.backgroundImage).toContain(firstId);
  expect(elements[1]?.style.backgroundImage).toContain(secondId);
  expect(random).not.toHaveBeenCalled();

  const pieces = artFixture.slots.empty ?? [];
  expect(themeArtChoice(pieces.slice(1), firstId, () => 0)?.id).toBe(secondId);
  expect(themeArtChoice([], firstId, () => 0)).toBeUndefined();
});

test("natural-size pieces use an intrinsic image with a bounded size and their own anchor", () => {
  const view = render(
    <ThemeArtContext
      value={{
        ...artFixture,
        slots: {
          empty: [
            {
              id: "a".repeat(64),
              opacity: 0.4,
              blend: "screen",
              fit: "none",
              anchor: "bottom",
              size: 25,
            },
          ],
        },
      }}
    >
      <ThemeArt slot="empty" />
    </ThemeArtContext>,
  );
  expect(view.container.querySelector<HTMLElement>(".theme-art")?.style.backgroundImage).toBe("");
  const img = view.container.querySelector("img");
  expect(img?.src).toBe(`foom-theme://bitmap/${"a".repeat(64)}`);
  expect(img?.style.maxWidth).toBe("25cqmin");
  expect(img?.style.maxHeight).toBe("25cqmin");
  expect(img?.parentElement?.dataset["anchor"]).toBe("bottom");
  expect(img?.alt).toBe("");
});

test("a board dialog has no artwork when empty and header artwork are active", () => {
  const view = render(
    <ThemeArtContext value={artFixture}>
      <ThemeArt slot="empty" />
      <ThemeArt slot="tile-header" />
      <ActionError close={() => {}} message="A fixture error" />
    </ThemeArtContext>,
  );
  expect(view.container.querySelectorAll("[data-theme-art]")).toHaveLength(2);
  const dialog = view.getByRole("dialog", { name: "Action failed" });
  expect(dialog.querySelector("[data-theme-art]")).toBeNull();
  expect(dialog.outerHTML).not.toContain("foom-theme:");
});

test("Contour reserves distinct pieces and retains assignments when empty tiles change order", () => {
  const pieces = artFixture.slots.empty ?? [];
  const [first, second] = pieces.map(({ id }) => id);
  const previous = new Map<string, string>();
  const initial = assignDistinctThemeArt(pieces, ["left", "right"], previous);
  expect([...initial]).toEqual([
    ["left", first],
    ["right", second],
  ]);
  expect(assignDistinctThemeArt(pieces, ["right", "left"], initial)).toBe(initial);

  const overflow = assignDistinctThemeArt(pieces, ["new", "right", "left"], initial);
  expect(overflow.get("left")).toBe(first);
  expect(overflow.get("right")).toBe(second);
  expect([first, second]).toContain(overflow.get("new"));
  expect(assignDistinctThemeArt(pieces, ["new", "right", "left"], overflow)).toBe(overflow);

  const replacement = assignDistinctThemeArt(pieces, ["right", "new"], overflow);
  expect(replacement.get("right")).toBe(second);
  expect(replacement.get("new")).toBe(first);
  expect(assignDistinctThemeArt([], ["right", "new"], replacement).size).toBe(0);
});

test("Greenbar paints fixed paper edges while its tile header keeps its original image placement", () => {
  const view = render(
    <ThemeArtContext value={{ ...artFixture, theme: "greenbar" }}>
      <ThemeArt slot="sidebar" />
      <ThemeArt slot="tile-header" />
    </ThemeArtContext>,
  );
  const paper = view.container.querySelector<HTMLElement>('[data-theme-art="sidebar"]');
  const header = view.container.querySelector<HTMLElement>('[data-theme-art="tile-header"]');
  expect(paper?.style.borderImageSource).toContain("foom-theme://bitmap/");
  expect(paper?.style.backgroundImage).toBe("");
  expect(header?.style.backgroundImage).toContain("foom-theme://bitmap/");
});

test("Night Market anchors its tube and fits the full image inside narrow headers", () => {
  const view = render(
    <ThemeArtContext
      value={{
        theme: "night-market",
        slots: {
          "tile-header": [
            { id: "a".repeat(64), opacity: 0.16, blend: "normal", fit: "cover", anchor: "right" },
          ],
        },
      }}
    >
      <ThemeArt slot="tile-header" />
    </ThemeArtContext>,
  );
  const header = view.container.querySelector<HTMLElement>('[data-theme-art="tile-header"]');
  expect(header?.style.left).toBe("auto");
  expect(header?.style.width).toBe("100%");
  expect(header?.style.maxWidth).toBe("220px");
  expect(header?.style.backgroundSize).toBe("100% 100%");
  expect(header?.style.backgroundRepeat).toBe("no-repeat");
});
