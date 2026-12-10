import { createContext, use, useState } from "react";
import type { CSSProperties } from "react";
import type {
  ActiveThemeBitmaps,
  ThemeBitmapPaint,
  ThemeBitmapSlot,
} from "../../shared/theme-bitmap";

export const ThemeArtContext = createContext<ActiveThemeBitmaps | undefined>(undefined);

/** A mounted surface keeps its piece until that piece is no longer available. */
export function themeArtChoice(
  pieces: readonly ThemeBitmapPaint[],
  previous: string | undefined,
  random: () => number = Math.random,
): ThemeBitmapPaint | undefined {
  return pieces.find(({ id }) => id === previous) ?? pieces[Math.floor(random() * pieces.length)];
}

/** Preserve existing tile choices first, then use each available variant before reusing one. */
export function assignDistinctThemeArt(
  pieces: readonly ThemeBitmapPaint[],
  tiles: readonly string[],
  previous: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  if (!pieces.length || !tiles.length) return previous.size ? new Map() : previous;
  const ids = new Set(pieces.map(({ id }) => id));
  const unused = new Set(ids);
  const present = new Set(tiles);
  const assigned = new Map<string, string>();
  for (const [tile, id] of previous) {
    if (present.has(tile) && unused.delete(id)) assigned.set(tile, id);
  }
  for (const [index, tile] of tiles.entries()) {
    if (assigned.has(tile)) continue;
    const prior = previous.get(tile);
    const id =
      unused.values().next().value ??
      (prior !== undefined && ids.has(prior) ? prior : pieces[index % pieces.length]?.id);
    if (id === undefined) continue;
    unused.delete(id);
    assigned.set(tile, id);
  }
  return assigned.size === previous.size &&
    tiles.every((tile) => assigned.get(tile) === previous.get(tile))
    ? previous
    : assigned;
}

export function ThemeArt({
  slot,
  artworkId,
  className,
  style,
  hidden,
  direction,
}: {
  slot: ThemeBitmapSlot;
  artworkId?: string | undefined;
  className?: string;
  style?: CSSProperties;
  hidden?: boolean;
  direction?: "horizontal" | "vertical";
}) {
  const art = use(ThemeArtContext);
  const pieces = art?.slots[slot];
  const [id, setId] = useState<string>();
  const paint = pieces && themeArtChoice(pieces, artworkId ?? id);
  if (paint?.id !== id) setId(paint?.id);
  if (!paint) return null;
  const url = `foom-theme://bitmap/${paint.id}`;
  const paperFeed = art.theme === "greenbar" && slot !== "tile-header";
  const intrinsic = paint.fit === "none";
  const edgeTube = art.theme === "night-market" && slot === "tile-header";
  const limit = paint.size === undefined ? undefined : `${String(paint.size)}cqmin`;
  return (
    <div
      aria-hidden="true"
      className={className ? `theme-art ${className}` : "theme-art"}
      data-theme-art={slot}
      data-direction={direction}
      data-fit={paint.fit}
      data-paper-feed={paperFeed || undefined}
      hidden={hidden}
      style={{
        ...style,
        opacity: paint.opacity,
        mixBlendMode: paint.blend,
        ...(edgeTube && { left: "auto", width: "100%", maxWidth: 220 }),
        ...(paperFeed && { borderImageSource: `url("${url}")` }),
        ...(!intrinsic &&
          !paperFeed && {
            backgroundImage: `url("${url}")`,
            backgroundSize: edgeTube ? "100% 100%" : paint.fit === "tile" ? "auto" : paint.fit,
            backgroundRepeat: paint.fit === "tile" ? "repeat" : "no-repeat",
            backgroundPosition: paint.anchor.replace("-", " "),
          }),
      }}
    >
      {intrinsic && (
        <div className="theme-art-intrinsic" data-anchor={paint.anchor}>
          <img src={url} alt="" draggable={false} style={{ maxWidth: limit, maxHeight: limit }} />
        </div>
      )}
    </div>
  );
}
