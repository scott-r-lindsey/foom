import type { ReviewCheckout } from "./review-worktrees";
import type { Repository, Worktree } from "../../shared/worktrees";
import type { FetchFacts, ForgeProviderFor } from "./worktree-features.d";

export interface WorktreeStoredState {
  version: 1;
  repositories: string[];
  registrations?: { path: string; id: string }[];
  pendingRemovals?: PendingRemoval[];
  parents?: { path: string; identity: string }[];
  managed: {
    path: string;
    repository: string;
    root: string;
    identity: string;
    directoryIdentity?: string;
    review?: ReviewCheckout;
  }[];
}
export interface InventoryDependencies {
  listWorktrees(repository: string): Promise<readonly Worktree[]>;
}
export interface IdentityDependencies extends InventoryDependencies {
  displayCommon?(): Promise<string>;
  git(cwd: string, args: string[]): Promise<string>;
  validatePath(path: string): void;
  realpath(path: string): Promise<string>;
}
export interface BranchCleanupDependencies extends InventoryDependencies {
  validateBranch(repository: string, branch: string): Promise<void>;
}
export interface FetchStateDependencies {
  repository(path: string): Repository;
  validateBranch(repository: string, branch: string): Promise<void>;
  invalidatePanels(): void;
  now(): number;
}
export interface PanelFactsDependencies {
  launchIdentity(repository: string, path: string): Promise<string>;
  fetchFacts: (repository: string) => FetchFacts | undefined;
  now(): number;
}
export interface MergePolicyDependencies extends BranchCleanupDependencies {
  checkRemovalIdentity(repository: string, path: string, identity: string): Promise<void>;
  mergedDefault(repository: string, refresh: boolean): Promise<string>;
  changes(repository: string, path: string, identity?: string): Promise<string>;
  forgeRemote(repository: string): Promise<string | undefined>;
  forgeProviderFor: ForgeProviderFor;
  fetchFacts: (repository: string) => FetchFacts | undefined;
}

export interface PendingRemoval {
  path: string;
  repository: string;
  root: string;
  directoryIdentity: string;
}

export interface DisplaySnapshot {
  markers: Map<string, boolean>;
  trees: Promise<readonly Worktree[]>;
  common: Promise<string> | undefined;
  refsChanged: boolean;
  fallbackUntil: number;
  identities: Map<string, DisplayIdentity>;
}

export interface DisplayIdentity {
  row: string;
  result: Promise<string>;
  verified: boolean;
}
