import { createContext, use, useCallback } from "react";
import { useBoardSnapshot } from "../data/view-hooks";
import type { BoardSource } from "./board-source.d";
import type { PreviewSummary } from "../../shared/workspace";

const emptyPreviews: readonly PreviewSummary[] = [];
// The live adapter has already ordered workspace, inventory, forge and preview
// publications. Capture them together so a tile and its sidebar read one version.
function snapshot(source: BoardSource) {
  return {
    rows: source.getSnapshot(),
    repositories:
      source.getSidebar?.() ??
      (source.getRepositories?.() ?? []).map((name) => ({ name, path: name, worktrees: [] })),
    machines: source.getMachines?.() ?? [],
    previews: source.previews?.getSnapshot() ?? emptyPreviews,
    history: source.previews?.getHistory?.() ?? [],
    shell: source.shellName?.(),
    home: source.homeShell?.(),
    ready: source.isReady?.() !== false,
    sidebarReady: source.isSidebarReady?.() !== false,
    previewsReady: source.previews?.isReady?.() !== false,
  };
}
export const BoardStructure = createContext<ReturnType<typeof snapshot> | undefined>(undefined);
export function usePublishedStructure(source: BoardSource) {
  return useBoardSnapshot(
    source,
    useCallback(() => snapshot(source), [source]),
  );
}

export function useBoardStructure(source: BoardSource) {
  const published = use(BoardStructure);
  // Standalone in-memory surfaces can also receive synchronous prop edits.
  return source.connect && published ? published : snapshot(source);
}
