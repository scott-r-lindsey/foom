import type { PreviewSummary } from "./workspace";

export interface PreviewRecord {
  id: string;
  /** Captured preview root. The field name is retained for legacy registries. */
  worktree: string;
  relativePath: string;
  network: boolean;
  bundled?: "manual";
  decisionOpened?: true;
  agentOpened?: true;
  openedBy?: { terminalId: string; agent: string };
}
export interface PreviewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
}
export type PreviewPlacement = "landing" | "empty" | "column" | "replace" | "existing" | "sidebar";
export interface PreviewSnapshot {
  id: string;
  bounds: PreviewBounds;
  image: string;
  version: number;
}
export interface PreviewNavigation {
  id: string;
  back: boolean;
  forward: boolean;
}
export type PreviewCover = boolean | "decisions";

export interface PreviewApi {
  navigation?(id: string): Promise<PreviewNavigation>;
  travel?(id: string, direction: "back" | "forward"): Promise<void>;
  onNavigation?(callback: (state: PreviewNavigation) => void): () => void;
  describe?(id: string): Promise<PreviewSummary>;
  onPlace?(callback: (id: string, expiresAt: number) => Promise<PreviewPlacement>): () => void;
  copyPath?(id: string): Promise<void>;
  pick(worktree: string): Promise<string | null>;
  popout(id: string): Promise<void>;
  network(id: string, enabled: boolean): Promise<void>;
  reload(id: string): Promise<void>;
  close(id: string): Promise<void>;
  bounds(id: string, bounds: PreviewBounds): Promise<void>;
  painted(id: string, version: number): Promise<void>;
  cover(covered: PreviewCover): Promise<void>;
  onSnapshots(callback: (snapshots: readonly PreviewSnapshot[]) => void): () => void;
}

export interface PreviewOpenAction {
  id: string;
  terminalId: string;
  path: string;
  at: number;
}
