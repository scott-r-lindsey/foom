import { anchoredOrigin, MINIMUM_SIZE, scaledBounds, scaledSize } from "./appearance";
import type { Point, Rect, Size } from "./appearance";

type ScaledWindow = {
  getBounds(): Rect;
  getContentBounds(): Rect;
  setBounds(bounds: Rect): void;
  setMinimumSize(width: number, height: number): void;
  isMaximized(): boolean;
  isFullScreen(): boolean;
  on(event: "resize", listener: () => void): unknown;
};

const inside = (point: Point, rect: Rect) =>
  point.x >= rect.x &&
  point.y >= rect.y &&
  point.x < rect.x + rect.width &&
  point.y < rect.y + rect.height;

export interface WindowScale {
  /** Zoom at which the current normal bounds were sized. */
  readonly normalScale: number;
  readonly baseContentSize: Size;
  readonly maximized: boolean;
  /** Resize for a new interface scale or restore the saved content size. */
  apply: (scale: number, restore?: boolean) => void;
  /**
   * Grow or shrink from this screen point on the next resize, so whatever is under
   * the pointer stays under it; undefined goes back to keeping the top-left corner.
   */
  anchorAt: (point: Point | undefined) => void;
}

/**
 * Keeps the window's size in step with interface zoom, both ways. It remembers the
 * content's size at 100% so zooming in and back out returns to the same window, and a
 * resize by the user sets a new size at 100%. Maximized and full-screen windows
 * aren't resized.
 */
export function attachWindowScale(
  window: ScaledWindow,
  workArea: (bounds: Rect) => Rect,
  initialScale: number,
  minimumSize = MINIMUM_SIZE,
  initialContentSize?: Size,
): WindowScale {
  let scale = initialScale;
  let normalScale = initialScale;
  let anchor: Point | undefined;
  const toBase = (size: Size): Size => ({
    width: (size.width * 100) / scale,
    height: (size.height * 100) / scale,
  });
  let base = initialContentSize ?? toBase(window.getContentBounds());
  // Our own resizes also raise "resize"; only a different size came from the user.
  let expected: Size | undefined;
  const isExpected = ({ width, height }: Size) =>
    expected !== undefined &&
    Math.abs(width - expected.width) <= 2 &&
    Math.abs(height - expected.height) <= 2;
  window.on("resize", () => {
    if (isExpected(window.getBounds())) return;
    expected = undefined;
    if (!window.isMaximized() && !window.isFullScreen()) {
      base = toBase(window.getContentBounds());
      normalScale = scale;
    }
  });
  return {
    get baseContentSize() {
      return base;
    },
    get maximized() {
      // On macOS, fitting the work area can report as a native maximize.
      return window.isMaximized() && !isExpected(window.getBounds());
    },
    get normalScale() {
      return normalScale;
    },
    anchorAt: (point) => {
      anchor = point;
    },
    apply: (next, restore = false) => {
      if (next === scale && !restore) return;
      const ratio = next / scale;
      scale = next;
      const bounds = window.getBounds();
      const content = window.getContentBounds();
      const area = workArea(bounds);
      const minimum = scaledSize(minimumSize, scale, area);
      window.setMinimumSize(minimum.width, minimum.height);
      // macOS also reports maximized when our own resize fills the work area.
      // That window must still shrink; only a user-maximized window stays put.
      if (!restore && ((window.isMaximized() && !isExpected(bounds)) || window.isFullScreen()))
        return;
      // Only a pointer inside the page anchors; elsewhere it didn't click anything here.
      const origin =
        anchor && inside(anchor, content) ? anchoredOrigin(bounds, content, anchor, ratio) : bounds;
      const frame = {
        width: bounds.width - content.width,
        height: bounds.height - content.height,
      };
      const target = scaledBounds(bounds, base, scale, area, origin, frame, minimumSize);
      expected = target;
      normalScale = scale;
      window.setBounds(target);
    },
  };
}
