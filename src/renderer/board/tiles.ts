import { projectStartupLayout } from "./startup-layout";
import type { BoardRow } from "./board.d";
import { conversationId } from "../../shared/conversation";
import type {
  TileStartupReservation,
  TileMetrics,
  TileDirection,
  TileContent,
  TilePlacement,
  TileDrag,
  DropZone,
  TileLayout,
  TileLeaf,
  TileNode,
  TileRect,
  TileSplit,
} from "./tiles.d";
type TileRemovalControl = {
  action: "hide" | "close";
  label: string;
  glyph: string;
  disabledReason: string | undefined;
};

export function tileRemovalControls(
  row: BoardRow | undefined,
  preview = false,
): readonly [hide: TileRemovalControl, close: TileRemovalControl] {
  const forget = row?.unavailable && row.exited;
  let hideReason: string | undefined;
  if (preview) hideReason = "Hide: previews cannot be hidden";
  else if (row?.startup) hideReason = "Hide: only started sessions can be hidden";
  else if (forget) hideReason = "Hide: the host is unavailable";
  else if (
    row?.exited &&
    (row.config || row.kind !== "agent" || !conversationId(row.conversationId))
  )
    hideReason = "Hide: only resumable agents can be hidden after exit";
  const closeReason =
    preview || row?.startup || row?.exited ? undefined : "Close: stop the session first";
  return [
    { action: "hide", label: "Hide", glyph: "−", disabledReason: hideReason },
    {
      action: "close",
      label: forget ? "Forget…" : "Close",
      glyph: "×",
      disabledReason: closeReason,
    },
  ];
}
export const MIN_TILE_COLUMNS = 12;
const id = () => crypto.randomUUID();
export const newTile = (): TileLeaf => ({ kind: "tile", id: id(), content: null });
export const initialLayout = (): TileLayout => {
  const tree = newTile();
  return { tree, focused: tree.id, maximized: null };
};
export function leaves(tree: TileNode): TileLeaf[] {
  return tree.kind === "tile" ? [tree] : [...leaves(tree.first), ...leaves(tree.second)];
}
export const clampRatio = (ratio: number) =>
  Number.isFinite(ratio) ? Math.max(0.15, Math.min(0.85, ratio)) : 0.5;
function update(tree: TileNode, target: string, fn: (node: TileNode) => TileNode): TileNode {
  if (tree.id === target) return fn(tree);
  return tree.kind === "tile"
    ? tree
    : { ...tree, first: update(tree.first, target, fn), second: update(tree.second, target, fn) };
}
function split(
  first: TileNode,
  second: TileNode,
  direction: TileSplit["direction"],
  ratio = 0.5,
): TileSplit {
  return { kind: "split", id: id(), direction, ratio, first, second };
}
export function splitReason(
  layout: TileLayout,
  direction?: TileDirection | TileSplit["direction"],
  metrics?: TileMetrics,
): string | undefined {
  const depth = (node: TileNode, level = 0): number =>
    node.id === layout.focused
      ? level
      : node.kind === "tile"
        ? -1
        : Math.max(depth(node.first, level + 1), depth(node.second, level + 1));
  const targetDepth = depth(layout.tree);
  // Keep every constructible tree within the persisted format's resource bounds.
  if (targetDepth < 0) return "Space no longer available";
  if (targetDepth >= 64) return "Split depth limit reached";
  if (leaves(layout.tree).length >= 256) return "Tile limit reached";
  if (direction && metrics) {
    const candidate = createSplit(layout, direction);
    const repaired = fitLayout(candidate, metrics);
    const retained = leaves(repaired.tree);
    if (
      !retained.some((tile) => tile.id === candidate.landing) ||
      !retained.some((tile) => tile.id === layout.focused)
    ) {
      const rect = rectangles(candidate.tree, { x: 0, y: 0, ...metrics }).tiles.find(
        ({ tile }) => tile.id === candidate.landing,
      )?.rect;
      return rect && rect.width + 0.01 < Math.min(metrics.minWidth, metrics.width)
        ? "Too narrow to split"
        : "Too short to split";
    }
  }
  return undefined;
}
/** Arrows name the retained tile’s side; axes split empty space without a direction. */
export function splitTile(
  layout: TileLayout,
  direction: TileDirection | TileSplit["direction"],
  metrics?: TileMetrics,
): TileLayout {
  return splitReason(layout, direction, metrics) ? layout : createSplit(layout, direction);
}
function createSplit(
  layout: TileLayout,
  direction: TileDirection | TileSplit["direction"],
): TileLayout {
  const next = newTile();
  return {
    ...layout,
    maximized: null,
    tree: update(layout.tree, layout.focused, (node) =>
      split(
        direction === "right" || direction === "down" ? next : node,
        direction === "right" || direction === "down" ? node : next,
        direction === "left" || direction === "right" || direction === "horizontal"
          ? "horizontal"
          : "vertical",
      ),
    ),
    landing: next.id,
  };
}
function removeTile(layout: TileLayout): TileLayout {
  let focused = layout.focused;
  const remove = (node: TileNode): TileNode | null => {
    if (node.id === layout.focused) return null;
    if (node.kind === "tile") return node;
    const first = remove(node.first),
      second = remove(node.second);
    if (first && second) return { ...node, first, second };
    const sibling = first ?? second;
    if (sibling) focused = terminals(sibling)[0]?.id ?? leaves(sibling)[0]?.id ?? sibling.id;
    return sibling;
  };
  const remaining = remove(layout.tree);
  const tree = remaining ?? newTile();
  return {
    ...layout,
    tree,
    focused: remaining
      ? (terminals(tree).find((tile) => tile.id === focused)?.id ??
        terminals(tree)[0]?.id ??
        leaves(tree)[0]?.id ??
        tree.id)
      : tree.id,
    maximized: null,
  };
}
export function closeTile(layout: TileLayout): TileLayout {
  const tree = update(layout.tree, layout.focused, (node) =>
    node.kind === "tile" ? { ...node, content: null } : node,
  );
  return {
    ...layout,
    tree,
    landing: layout.focused,
    focused: terminals(tree)[0]?.id ?? layout.focused,
    maximized: null,
  };
}
export const hideSession = closeTile;

/** Horizontal descendants of the root are columns; vertical subtrees stay intact. */
function columns(tree: TileNode, width = 1): { tree: TileNode; width: number }[] {
  return tree.kind === "split" && tree.direction === "horizontal"
    ? [
        ...columns(tree.first, width * tree.ratio),
        ...columns(tree.second, width * (1 - tree.ratio)),
      ]
    : [{ tree, width }];
}
export function blankColumns(width: number): number {
  return Number.isFinite(width) ? Math.max(1, Math.min(3, Math.floor(width / 100))) : 1;
}
function addColumn(layout: TileLayout, content: TileContent): TileLayout {
  const count = columns(layout.tree).length;
  const next = { ...newTile(), content };
  return {
    ...layout,
    tree: split(layout.tree, next, "horizontal", count / (count + 1)),
    focused: next.id,
    maximized: null,
  };
}
/** Occupied leaves, including previews, in numbering order. */
export const terminals = (tree: TileNode): TileLeaf[] =>
  leaves(tree).filter((tile) => tile.content !== null);
export const landingSpace = (layout: TileLayout): TileLeaf | undefined =>
  leaves(layout.tree).find((tile) => tile.id === layout.landing && tile.content === null) ??
  leaves(layout.tree).find((tile) => tile.content === null);
export function growTarget(
  layout: TileLayout,
  direction: TileDirection,
): { split: TileSplit; side: TileNode } | { reason: string } {
  const walk = (node: TileNode): TileSplit[] | undefined => {
    if (node.id === layout.focused) return [];
    if (node.kind === "tile") return undefined;
    const path = walk(node.first) ?? walk(node.second);
    return path ? [...path, node] : undefined;
  };
  const axis = direction === "left" || direction === "right" ? "horizontal" : "vertical";
  const towardFirst = direction === "left" || direction === "up";
  const ancestor = walk(layout.tree)?.find(
    (node) =>
      node.direction === axis &&
      leaves(towardFirst ? node.second : node.first).some((tile) => tile.id === layout.focused),
  );
  const edge = { left: "left", right: "right", up: "top", down: "bottom" };
  const occupied = { left: "to the left", right: "to the right", up: "above", down: "below" };
  if (!ancestor) return { reason: `At the ${edge[direction]} edge` };
  const other = towardFirst ? ancestor.first : ancestor.second;
  return terminals(other).length
    ? { reason: `Occupied tile ${occupied[direction]}` }
    : { split: ancestor, side: towardFirst ? ancestor.second : ancestor.first };
}
export function growTile(layout: TileLayout, direction: TileDirection): TileLayout {
  const target = growTarget(layout, direction);
  return "reason" in target
    ? layout
    : { ...layout, maximized: null, tree: update(layout.tree, target.split.id, () => target.side) };
}
/** Removing an empty leaf gives its area to its sibling; occupied targets are inert. */
export function closeSpace(layout: TileLayout, target: string): TileLayout {
  if (!leaves(layout.tree).some((tile) => tile.id === target && tile.content === null))
    return layout;
  const next = removeTile({ ...layout, focused: target });
  return {
    ...next,
    focused: leaves(next.tree).some((tile) => tile.id === layout.focused)
      ? layout.focused
      : next.focused,
  };
}
export function ratioLimits(node: TileSplit): [number, number] {
  return [terminals(node.first).length ? 0.15 : 0, terminals(node.second).length ? 0.85 : 1];
}
/** Occupancy can change after resizing space; every occupied side regains its minimum. */
function fitRatios(tree: TileNode): TileNode {
  if (tree.kind === "tile") return tree;
  const [min, max] = ratioLimits(tree);
  return {
    ...tree,
    ratio: Math.max(min, Math.min(max, tree.ratio)),
    first: fitRatios(tree.first),
    second: fitRatios(tree.second),
  };
}
export function resizeSplit(
  layout: TileLayout,
  target: string,
  ratio: number,
  commit = false,
): TileLayout {
  return {
    ...layout,
    tree: update(layout.tree, target, (node) => {
      if (node.kind !== "split") return node;
      const [min, max] = ratioLimits(node);
      const value = Number.isFinite(ratio) ? Math.max(min, Math.min(max, ratio)) : 0.5;
      if (commit && min === 0 && value < 0.08) return node.second;
      if (commit && max === 1 && value > 0.92) return node.first;
      return { ...node, ratio: value };
    }),
  };
}

/** Count columns along the run's axis, including those inside perpendicular subtrees. */
function runSize(node: TileNode, direction: TileSplit["direction"]): number {
  if (node.kind === "tile") return 1;
  const first = runSize(node.first, direction);
  const second = runSize(node.second, direction);
  return node.direction === direction ? first + second : Math.max(first, second);
}
function evenRun(node: TileNode, direction: TileSplit["direction"]): TileNode {
  if (node.kind === "tile" || node.direction !== direction) return node;
  const first = runSize(node.first, direction);
  return {
    ...node,
    ratio: first / (first + runSize(node.second, direction)),
    first: evenRun(node.first, direction),
    second: evenRun(node.second, direction),
  };
}
/** Ascend only through consecutive same-axis parents of the chosen gutter. */
export function evenSplitRun(layout: TileLayout, target: string): TileLayout {
  const find = (node: TileNode, run?: TileSplit): TileSplit | undefined => {
    if (node.kind === "tile") return undefined;
    const root = run?.direction === node.direction ? run : node;
    return node.id === target ? root : (find(node.first, root) ?? find(node.second, root));
  };
  const run = find(layout.tree);
  return run
    ? { ...layout, tree: update(layout.tree, run.id, (node) => evenRun(node, run.direction)) }
    : layout;
}
/** Remove spaces before evening: collapsing a split can join previously separate runs. */
export function tidyTiles(layout: TileLayout): TileLayout {
  const prune = (node: TileNode): TileNode | null => {
    if (node.kind === "tile") return node.content === null ? null : node;
    const first = prune(node.first),
      second = prune(node.second);
    return first && second ? { ...node, first, second } : (first ?? second);
  };
  const even = (node: TileNode): TileNode => {
    if (node.kind === "tile") return node;
    return evenRun({ ...node, first: even(node.first), second: even(node.second) }, node.direction);
  };
  const firstLeaf = (node: TileNode): TileLeaf =>
    node.kind === "tile" ? node : firstLeaf(node.first);
  const tree = even(
    prune(layout.tree) ??
      leaves(layout.tree).find((tile) => tile.id === layout.focused) ??
      firstLeaf(layout.tree),
  );
  return {
    tree,
    focused: leaves(tree).find((tile) => tile.id === layout.focused)?.id ?? firstLeaf(tree).id,
    maximized: null,
  };
}

function validMetrics(metrics: TileMetrics | undefined): metrics is TileMetrics {
  return Boolean(
    metrics && Object.values(metrics).every((value) => Number.isFinite(value) && value > 0),
  );
}
function tileSizeReason(rect: TileRect, minWidth: number, minHeight: number): string | undefined {
  if (rect.width + 0.01 < minWidth) return "Too narrow to split";
  if (rect.height + 0.01 < minHeight) return "Too short to split";
  return undefined;
}

/** Repair measured geometry without ever removing an occupied leaf. */
export function fitLayout(
  layout: TileLayout,
  metrics: TileMetrics | undefined,
  commit = true,
): TileLayout {
  if (!validMetrics(metrics)) return layout;
  const { width, height } = metrics;
  const minWidth = Math.min(metrics.minWidth, width);
  const minHeight = Math.min(metrics.minHeight, height);
  const area = { x: 0, y: 0, width, height };
  let tree = layout.tree;
  // Recompute after each removal: its sibling may now have enough room to survive.
  for (;;) {
    const small =
      commit &&
      rectangles(tree, area).tiles.find(
        ({ tile, rect }) => !tile.content && tileSizeReason(rect, minWidth, minHeight),
      );
    if (!small || tree.kind === "tile") break;
    const remove = (node: TileNode): TileNode | null => {
      if (node.id === small.tile.id) return null;
      if (node.kind === "tile") return node;
      const first = remove(node.first),
        second = remove(node.second);
      return first && second
        ? first === node.first && second === node.second
          ? node
          : { ...node, first, second }
        : (first ?? second);
    };
    tree = remove(tree) ?? tree;
  }
  const minimum = (node: TileNode): { width: number; height: number } => {
    if (node.kind === "tile")
      return node.content || commit
        ? { width: minWidth, height: minHeight }
        : { width: 0, height: 0 };
    const a = minimum(node.first),
      b = minimum(node.second);
    return node.direction === "horizontal"
      ? { width: a.width + b.width, height: Math.max(a.height, b.height) }
      : { width: Math.max(a.width, b.width), height: a.height + b.height };
  };
  const fit = (node: TileNode, w: number, h: number): TileNode => {
    if (node.kind === "tile" || w <= 0 || h <= 0) return node;
    const a = minimum(node.first),
      b = minimum(node.second);
    const horizontal = node.direction === "horizontal";
    const total = horizontal ? w : h;
    const firstMin = horizontal ? a.width : a.height;
    const secondMin = horizontal ? b.width : b.height;
    // If occupants cannot all fit, share the shortage without hiding any of them.
    const scale = Math.min(1, total / (firstMin + secondMin));
    const ratio = Math.max(
      (firstMin * scale) / total,
      Math.min(1 - (secondMin * scale) / total, node.ratio),
    );
    const first = fit(node.first, horizontal ? w * ratio : w, horizontal ? h : h * ratio);
    const second = fit(
      node.second,
      horizontal ? w * (1 - ratio) : w,
      horizontal ? h : h * (1 - ratio),
    );
    return ratio === node.ratio && first === node.first && second === node.second
      ? node
      : { ...node, ratio, first, second };
  };
  tree = fit(tree, width, height);
  if (
    commit &&
    tree.kind === "split" &&
    rectangles(tree, area).tiles.some(
      ({ tile, rect }) => !tile.content && tileSizeReason(rect, minWidth, minHeight),
    )
  )
    return fitLayout({ ...layout, tree }, metrics);
  const tiles = leaves(tree);
  const focused = tiles.some((tile) => tile.id === layout.focused)
    ? layout.focused
    : (terminals(tree)[0]?.id ?? tiles[0]?.id ?? tree.id);
  const maximized = tiles.some((tile) => tile.id === layout.maximized) ? layout.maximized : null;
  const landing = tiles.some((tile) => tile.id === layout.landing && !tile.content)
    ? layout.landing
    : undefined;
  return tree === layout.tree &&
    focused === layout.focused &&
    maximized === layout.maximized &&
    landing === layout.landing
    ? layout
    : { ...layout, tree, focused, maximized, landing };
}

export function placeContent(
  layout: TileLayout,
  content: TileContent,
  replace = false,
  placement: TilePlacement = { columns: 0 },
): TileLayout | null {
  const requested = leaves(layout.tree).find((tile) => tile.id === layout.focused);
  if (replace && !requested) return null;
  layout = fitLayout(layout, placement.metrics);
  // An asynchronous New shell here reply may outlive its now-collapsed space.
  if (
    replace &&
    requested &&
    !requested.content &&
    !leaves(layout.tree).some((tile) => tile.id === requested.id)
  )
    replace = false;
  if (!replace && layout.tree.kind === "tile" && layout.tree.content === null) {
    const count = blankColumns(placement.columns);
    if (count > 1) {
      let tree: TileNode = layout.tree;
      for (let index = 1; index < count; index++)
        tree = split(tree, newTile(), "horizontal", index / (index + 1));
      layout = { ...layout, tree };
    }
  }
  const tiles = leaves(layout.tree);
  const visible = tiles.find(
    (tile) => contentId(tile.content) === contentId(content) && tile.content?.kind === content.kind,
  );
  const focused = tiles.find((tile) => tile.id === layout.focused);
  const target = replace ? focused : (visible ?? landingSpace(layout));
  if (!target) {
    if (replace) return null;
    const cols = columns(layout.tree);
    const scale = cols.length / (cols.length + 1);
    const fits =
      Math.min(1 / (cols.length + 1), ...cols.map((col) => col.width * scale)) *
        placement.columns >=
      MIN_TILE_COLUMNS;
    const depth = (node: TileNode): number =>
      node.kind === "tile" ? 0 : 1 + Math.max(depth(node.first), depth(node.second));
    const canGrow = tiles.length < 256 && depth(layout.tree) < 64;
    if (fits && canGrow) return fitLayout(addColumn(layout, content), placement.metrics);
    const eligible = tiles.filter(
      (tile) =>
        tile.content &&
        (!placement.preserveFocus || tile.id !== layout.focused) &&
        !placement.needsYou?.has(sessionId(tile) ?? ""),
    );
    const unfocused = eligible.filter((tile) => tile.id !== layout.focused);
    const oldest = (unfocused.length ? unfocused : eligible).sort(
      (a, b) => (placement.focusedAt?.get(a.id) ?? 0) - (placement.focusedAt?.get(b.id) ?? 0),
    )[0];
    if (oldest) return placeContent({ ...layout, focused: oldest.id }, content, true, placement);
    return canGrow ? fitLayout(addColumn(layout, content), placement.metrics) : null;
  }
  let tree = layout.tree;
  if (replace && visible && visible.id !== target.id)
    tree = update(tree, visible.id, (node) => ({ ...node, content: null }));
  tree = update(tree, target.id, (node) => ({ ...node, content }));
  return fitLayout(
    {
      ...layout,
      tree,
      focused: target.id,
      maximized: layout.maximized ? target.id : null,
    },
    placement.metrics,
  );
}
/** Flat rectangles let React keep each leaf under the same parent across tree edits. */
export function rectangles(
  tree: TileNode,
  area: TileRect = { x: 0, y: 0, width: 100, height: 100 },
): {
  tiles: { tile: TileLeaf; rect: TileRect }[];
  gutters: { split: TileSplit; rect: TileRect; area: TileRect }[];
} {
  if (tree.kind === "tile") return { tiles: [{ tile: tree, rect: area }], gutters: [] };
  const horizontal = tree.direction === "horizontal";
  const first = {
    ...area,
    width: horizontal ? area.width * tree.ratio : area.width,
    height: horizontal ? area.height : area.height * tree.ratio,
  };
  const second = {
    x: horizontal ? area.x + first.width : area.x,
    y: horizontal ? area.y : area.y + first.height,
    width: area.width - (horizontal ? first.width : 0),
    height: area.height - (horizontal ? 0 : first.height),
  };
  const a = rectangles(tree.first, first),
    b = rectangles(tree.second, second);
  return {
    tiles: [...a.tiles, ...b.tiles],
    gutters: [
      {
        split: tree,
        area,
        rect: {
          ...area,
          x: horizontal ? second.x : area.x,
          y: horizontal ? area.y : second.y,
          width: horizontal ? 0 : area.width,
          height: horizontal ? area.height : 0,
        },
      },
      ...a.gutters,
      ...b.gutters,
    ],
  };
}
export function neighbor(layout: TileLayout, direction: "left" | "right" | "up" | "down"): string {
  const tiles = rectangles(layout.tree).tiles.filter((item) => item.tile.content !== null);
  const current = tiles.find((item) => item.tile.id === layout.focused);
  if (!current) return layout.focused;
  const cx = current.rect.x + current.rect.width / 2,
    cy = current.rect.y + current.rect.height / 2;
  const horizontal = direction === "left" || direction === "right";
  const sign = direction === "left" || direction === "up" ? -1 : 1;
  return (
    tiles
      .filter((item) => item !== current)
      .map((item) => {
        const dx = item.rect.x + item.rect.width / 2 - cx,
          dy = item.rect.y + item.rect.height / 2 - cy;
        return {
          id: item.tile.id,
          forward: (horizontal ? dx : dy) * sign,
          distance: Math.abs(horizontal ? dy : dx) * 2 + Math.abs(horizontal ? dx : dy),
        };
      })
      .filter((item) => item.forward > 0)
      .sort((a, b) => a.distance - b.distance)[0]?.id ?? layout.focused
  );
}
export const TILE_STORAGE = "foom.tiles.v1";
/** Bounded, inert view metadata, including explicit collapsed choices. */
function expansionMap(value: unknown): Record<string, boolean> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, boolean] =>
        entry[0].length <= 4096 && typeof entry[1] === "boolean",
    ),
  );
}
/** Bounded, fail-closed parsing: persisted layout metadata never grants capabilities. */
export function restoreLayout(raw: string | null): TileLayout {
  try {
    if (!raw || raw.length > 100000) return initialLayout();
    const value: unknown = JSON.parse(raw);
    const ids = new Set<string>(),
      sessions = new Set<string>(),
      previews = new Set<string>();
    let valueVersion = 2;
    let count = 0;
    const parse = (node: unknown, depth: number): TileNode => {
      if (
        !node ||
        typeof node !== "object" ||
        !("kind" in node) ||
        !("id" in node) ||
        typeof node.id !== "string" ||
        !node.id ||
        node.id.length > 200 ||
        ids.has(node.id) ||
        depth > 64 ||
        ++count > 511
      )
        throw new Error("Invalid tile");
      ids.add(node.id);
      if (node.kind === "tile") {
        const raw =
          valueVersion === 1 && "session" in node
            ? node.session === null
              ? null
              : { kind: "terminal", session: node.session }
            : "content" in node
              ? node.content
              : null;
        let content: TileContent | null = null;
        if (raw && typeof raw === "object" && "kind" in raw) {
          const key =
            raw.kind === "terminal" ? "session" : raw.kind === "preview" ? "preview" : null;
          const candidate = key && key in raw ? (Reflect.get(raw, key) as unknown) : null;
          const known = raw.kind === "terminal" ? sessions : previews;
          if (
            typeof candidate === "string" &&
            candidate.length > 0 &&
            candidate.length <= 200 &&
            !known.has(candidate)
          ) {
            known.add(candidate);
            content =
              raw.kind === "terminal"
                ? { kind: "terminal", session: candidate }
                : { kind: "preview", preview: candidate };
          } else if (valueVersion === 1) throw new Error("Invalid session");
        } else if (valueVersion === 1 && raw !== null) throw new Error("Invalid session");
        return { kind: "tile", id: node.id, content };
      }
      if (
        node.kind !== "split" ||
        !("direction" in node) ||
        (node.direction !== "horizontal" && node.direction !== "vertical") ||
        !("ratio" in node) ||
        typeof node.ratio !== "number" ||
        !Number.isFinite(node.ratio) ||
        !("first" in node) ||
        !("second" in node)
      )
        throw new Error("Invalid split");
      return {
        kind: "split",
        id: node.id,
        direction: node.direction,
        ratio: node.ratio > 0 && node.ratio < 1 ? node.ratio : clampRatio(node.ratio),
        first: parse(node.first, depth + 1),
        second: parse(node.second, depth + 1),
      };
    };
    if (
      !value ||
      typeof value !== "object" ||
      !("version" in value) ||
      (value.version !== 1 && value.version !== 2) ||
      !("tree" in value)
    )
      return initialLayout();
    valueVersion = value.version;
    const tree = parse(value.tree, 0),
      tiles = leaves(tree);
    const focused =
      "focused" in value &&
      typeof value.focused === "string" &&
      tiles.some(
        (tile) =>
          tile.id === value.focused && (tile.content !== null || terminals(tree).length === 0),
      )
        ? value.focused
        : (terminals(tree)[0]?.id ?? tree.id);
    const landing =
      "landing" in value &&
      typeof value.landing === "string" &&
      tiles.some((tile) => tile.id === value.landing)
        ? value.landing
        : undefined;
    return {
      tree,
      focused,
      maximized: null,
      ...(landing ? { landing } : {}),
      ...("sidebarExpanded" in value
        ? { sidebarExpanded: expansionMap(value.sidebarExpanded) }
        : {}),
      ...("sidebarWidth" in value &&
      typeof value.sidebarWidth === "number" &&
      Number.isFinite(value.sidebarWidth) &&
      value.sidebarWidth >= 240 &&
      value.sidebarWidth <= 10000
        ? { sidebarWidth: value.sidebarWidth }
        : {}),
      ...("sidebarCollapsed" in value && typeof value.sidebarCollapsed === "boolean"
        ? { sidebarCollapsed: "sidebarCollapsed" in value && value.sidebarCollapsed }
        : {}),
    };
  } catch {
    return initialLayout();
  }
}
export function pruneContent(
  layout: TileLayout,
  inventory: { sessions: ReadonlySet<string>; previews: ReadonlySet<string> },
): TileLayout {
  const prune = (node: TileNode): TileNode =>
    node.kind === "tile"
      ? node.content &&
        !(node.content.kind === "terminal"
          ? inventory.sessions.has(node.content.session)
          : inventory.previews.has(node.content.preview))
        ? { ...node, content: null }
        : node
      : { ...node, first: prune(node.first), second: prune(node.second) };
  const freed = leaves(layout.tree).filter(
    (tile) =>
      tile.content &&
      !(tile.content.kind === "terminal"
        ? inventory.sessions.has(tile.content.session)
        : inventory.previews.has(tile.content.preview)),
  );
  const landing = freed.at(-1)?.id;
  const tree = prune(layout.tree);
  const occupied = terminals(tree);
  const focused =
    occupied.find((tile) => tile.id === layout.focused)?.id ??
    occupied[0]?.id ??
    leaves(tree)[0]?.id ??
    tree.id;
  return {
    ...layout,
    tree,
    focused,
    maximized: occupied.some((tile) => tile.id === layout.maximized) ? layout.maximized : null,
    ...(landing ? { landing } : {}),
  };
}
export function saveLayout(
  storage: Pick<Storage, "setItem">,
  layout: TileLayout,
  key = TILE_STORAGE,
  reservations: readonly TileStartupReservation[] = [],
): void {
  layout = projectStartupLayout(layout, reservations);
  let tree = layout.tree;
  // Stale or untracked view-only assignments cannot become stored terminal IDs.
  for (const tile of leaves(tree))
    if (sessionId(tile)?.startsWith("launch_"))
      tree = update(tree, tile.id, (node) => ({ ...node, content: null }));
  if (tree !== layout.tree) {
    const tiles = leaves(tree);
    layout = {
      ...layout,
      tree,
      focused: tiles.some((tile) => tile.id === layout.focused)
        ? layout.focused
        : (tiles[0]?.id ?? tree.id),
      landing: tiles.some((tile) => tile.id === layout.landing && tile.content === null)
        ? layout.landing
        : undefined,
    };
  }
  storage.setItem(
    key,
    JSON.stringify({
      version: 2,
      tree: layout.tree,
      focused: layout.focused,
      landing: layout.landing,
      sidebarCollapsed: layout.sidebarCollapsed,
      sidebarWidth: layout.sidebarWidth,
      sidebarExpanded: layout.sidebarExpanded,
    }),
  );
}

/** Swap whole leaves, preserving their controllers and session assignments. */
export function swapTiles(layout: TileLayout, from: string, to: string): TileLayout {
  const tiles = leaves(layout.tree);
  const a = tiles.find((tile) => tile.id === from);
  const b = tiles.find((tile) => tile.id === to);
  if (!a || !b || a === b) return layout;
  const swap = (node: TileNode): TileNode =>
    node.id === from
      ? b
      : node.id === to
        ? a
        : node.kind === "tile"
          ? node
          : { ...node, first: swap(node.first), second: swap(node.second) };
  return { ...layout, tree: fitRatios(swap(layout.tree)), focused: from, maximized: null };
}

function dropOrigin(tree: TileNode, drag: TileDrag | undefined): TileLeaf | undefined {
  return (
    drag &&
    leaves(tree).find((tile) =>
      drag.kind === "tile"
        ? tile.id === drag.id
        : drag.kind === "preview"
          ? tile.content?.kind === "preview" && tile.content.preview === drag.id
          : sessionId(tile) === drag.id,
    )
  );
}

/** A local drop onto its content's current tile does nothing, from either handle. */
export function isDropOnOrigin(
  layout: TileLayout,
  drag: TileDrag | undefined,
  target: string,
): boolean {
  return dropOrigin(layout.tree, drag)?.id === target;
}

/** An edge drop is occupied before repair; neighboring tiles may lend it room. */
function edgeDrop(
  layout: TileLayout,
  drag: TileDrag | undefined,
  target: string,
  zone: Exclude<DropZone, "center">,
  metrics: TileMetrics | undefined,
): { layout: TileLayout; reason?: string | undefined } {
  const destination = leaves(layout.tree).find((tile) => tile.id === target);
  const origin = dropOrigin(layout.tree, drag);
  if (!destination || origin === destination || (drag?.kind === "tile" && !origin))
    return { layout };
  const wholeLeaf = drag?.kind === "tile";
  const base = wholeLeaf && origin ? removeTile({ ...layout, focused: origin.id }) : layout;
  const focused = { ...base, focused: target };
  const reason = splitReason(focused);
  if (reason) {
    // A visible sidebar origin can move as a whole leaf at split resource limits.
    return origin && !wholeLeaf
      ? edgeDrop(layout, { kind: "tile", id: origin.id }, target, zone, metrics)
      : { layout, reason };
  }
  const added = createSplit(
    focused,
    zone === "left" || zone === "right" ? "horizontal" : "vertical",
  );
  const fresh = leaves(added.tree).find((tile) => tile.id === added.landing);
  if (!fresh) return { layout };
  const moving =
    wholeLeaf && origin
      ? origin
      : {
          ...fresh,
          // A foreign drag preview needs occupancy, not the incoming content identity.
          content:
            drag?.kind === "preview"
              ? { kind: "preview" as const, preview: drag.id }
              : { kind: "terminal" as const, session: drag?.id ?? fresh.id },
        };
  let tree = update(added.tree, fresh.id, () => moving);
  if (origin && !wholeLeaf) tree = update(tree, origin.id, () => ({ ...origin, content: null }));
  const placed = { tree: fitRatios(tree), focused: moving.id, maximized: null };
  const positioned =
    zone === "left" || zone === "up" ? swapTiles(placed, moving.id, target) : placed;
  const next = fitLayout(positioned, metrics);
  if (validMetrics(metrics)) {
    const before = new Map(
      rectangles(layout.tree, { x: 0, y: 0, ...metrics }).tiles.map(({ tile, rect }) => [
        tile.id,
        rect,
      ]),
    );
    for (const { tile, rect } of rectangles(next.tree, { x: 0, y: 0, ...metrics }).tiles) {
      // A shrunken board may already have undersized occupied tiles. Only new
      // shortages or worsening an existing shortage can block this operation.
      const previous = before.get(tile.id === moving.id && origin ? origin.id : tile.id);
      const refusal = tileSizeReason(
        rect,
        Math.min(metrics.minWidth, metrics.width, previous?.width ?? Infinity),
        Math.min(metrics.minHeight, metrics.height, previous?.height ?? Infinity),
      );
      if (refusal) return { layout, reason: refusal };
    }
  }
  return { layout: next };
}

/** Refusals and commits share the complete occupied drop, including origin removal. */
export function dropReason(
  layout: TileLayout,
  drag: TileDrag | undefined,
  target: string,
  zone: DropZone,
  metrics?: TileMetrics,
): string | undefined {
  if (zone === "center" || !leaves(layout.tree).find((tile) => tile.id === target)?.content)
    return undefined;
  return edgeDrop(layout, drag, target, zone, metrics).reason;
}

/** Drops are atomic: refused splits never remove their source. */
export function dropTile(
  layout: TileLayout,
  drag: TileDrag,
  target: string,
  zone: DropZone,
  metrics?: TileMetrics,
): TileLayout {
  const destination = leaves(layout.tree).find((tile) => tile.id === target);
  const origin = dropOrigin(layout.tree, drag);
  if (!destination || origin === destination || (drag.kind === "tile" && !origin)) return layout;
  if (zone === "center" || destination.content === null) {
    if (drag.kind === "tile") return swapTiles(layout, drag.id, target);
    return (
      placeContent(
        { ...layout, focused: target },
        drag.kind === "preview"
          ? { kind: "preview", preview: drag.id }
          : { kind: "terminal", session: drag.id },
        true,
      ) ?? layout
    );
  }
  return edgeDrop(layout, drag, target, zone, metrics).layout;
}

export function dropZone(x: number, y: number): DropZone {
  const edge = Math.min(x, 1 - x, y, 1 - y);
  if (edge >= 0.25) return "center";
  if (edge === x) return "left";
  if (edge === 1 - x) return "right";
  return edge === y ? "up" : "down";
}

/** Consume the pre-multiwindow layout once; later windows start independently. */
export function loadLayout(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
  key = TILE_STORAGE,
  legacyExpanded?: Record<string, boolean>,
  restored = false,
): TileLayout {
  let raw = storage.getItem(key);
  let migrated = false;
  if (raw === null && key !== TILE_STORAGE) {
    raw = storage.getItem(TILE_STORAGE);
    migrated = raw !== null;
  }
  let layout = restoreLayout(raw);
  if (legacyExpanded !== undefined && layout.sidebarExpanded === undefined)
    layout = {
      ...layout,
      sidebarExpanded: raw === null && !restored ? {} : expansionMap(legacyExpanded),
    };
  if (raw !== null || legacyExpanded !== undefined) saveLayout(storage, layout, key);
  if (migrated) storage.removeItem(TILE_STORAGE);
  return layout;
}

export const sessionId = (tile: TileLeaf | undefined): string | undefined =>
  tile?.content?.kind === "terminal" ? tile.content.session : undefined;
export const contentId = (content: TileContent | null | undefined): string | undefined =>
  content?.kind === "terminal" ? content.session : content?.preview;
export function placeSession(
  layout: TileLayout,
  session: string,
  replace = false,
  placement: TilePlacement = { columns: 0 },
): TileLayout | null {
  return placeContent(layout, { kind: "terminal", session }, replace, placement);
}

/** Agent arrivals reuse full-board placement without moving keyboard focus. */
export function placeAgentPreview(
  layout: TileLayout,
  id: string,
  placement: TilePlacement = { columns: 0 },
): {
  layout: TileLayout;
  placement: "landing" | "empty" | "column" | "replace" | "existing" | "sidebar";
} {
  layout = fitLayout(layout, placement.metrics);
  if (
    leaves(layout.tree).some(
      (tile) => tile.content?.kind === "preview" && tile.content.preview === id,
    )
  )
    return { layout, placement: "existing" };
  const target = landingSpace(layout);
  const next = placeContent(layout, { kind: "preview", preview: id }, false, {
    ...placement,
    preserveFocus: true,
  });
  if (!next) return { layout, placement: "sidebar" };
  return {
    layout: { ...next, focused: layout.focused, maximized: layout.maximized },
    placement: target
      ? target.id === layout.landing
        ? "landing"
        : "empty"
      : leaves(next.tree).length > leaves(layout.tree).length
        ? "column"
        : "replace",
  };
}
