import { withGitMutation } from "../process-spawns";
import { randomUUID } from "node:crypto";
import { checkRemovalRetry, RetryRefusal } from "./worktree-removal-retry";
import type { DisplayIdentity, DisplaySnapshot, PendingRemoval } from "./worktree-state.d";
import { ControlError } from "../../shared/control-validation";
import { forgeBranch } from "../control/forge";
import {
  reviewRefs,
  unchangedReview,
  reviewExclusions,
  assertReviewRules,
} from "./review-worktrees";
import type { ReviewCheckout } from "./review-worktrees";
import { RemovalError } from "./worktree-outcome";
import { lstat, opendir, readFile, readdir, realpath, rm, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { readOwnedFile } from "../../node-common/owned-files";
import { ApplicationError, IncompleteRemovalError } from "../../shared/application-errors";
import type { GitPanelFacts } from "../../shared/panel";
import type {
  BranchInventory,
  CreatedWorktree,
  CreateWorktreeOptions,
  Repository,
  Worktree,
} from "../../shared/worktrees";
import type { ForgeProviderFactory } from "../control/forge.d";
import { inventoryWatchPaths } from "./inventory-watch";
import {
  adoptWorktree,
  assertInside,
  createWorktree,
  forgeProviderFor,
  git,
  pickRemote,
  parentIdentity,
  record,
  refNames,
  validatePath,
  within,
} from "./worktree-operations";
import { WorktreeStore } from "./worktree-store";
import { checkoutIdentity, gitCommonDirectory, worktreeIdentity } from "./worktree-identity";
import { WorktreeFetchState } from "./worktree-fetch-state";
import { WorktreePanelFacts } from "./worktree-panel-facts";
import { WorktreeMergePolicy } from "./worktree-merge-policy";
import { WorktreeBranchCleanup } from "./worktree-branch-cleanup";

export { absolutePath as registeredRepositoryPath } from "./worktree-operations";

const unwatchedDisplayIntervalMs = 1000;

/** Main-process service. Git membership authorizes management; managed records creation history. */
export class WorktreeService {
  private readonly repositories = new Map<string, Repository>();
  private readonly registrations = new Map<string, string>();
  private readonly legacyRegistrations = new Set<string>();
  /** A profile record cannot reference an ID synthesized only for this process. */
  async preserveRegistrationIdentity(path: string, id: string): Promise<void> {
    if (this.registrationIdentity(path) !== id) throw new Error("Repository registration changed");
    if (!this.legacyRegistrations.has(path)) return;
    await this.save();
    if (this.registrationIdentity(path) !== id) throw new Error("Repository registration changed");
    this.legacyRegistrations.delete(path);
  }
  registrationIdentity(path: string): string {
    this.repository(path);
    const id = this.registrations.get(path);
    if (!id) throw new Error("Repository registration unavailable");
    return id;
  }
  // Saved paths that could not be validated still have unknown Git membership.
  private readonly unavailableRepositories = new Set<string>();
  private readonly managed = new Map<
    string,
    {
      repository: string;
      root: string;
      identity: string;
      directoryIdentity?: string;
      review?: ReviewCheckout;
    }
  >();
  private readonly pendingRemovals = new Map<string, PendingRemoval>();
  private readonly retrying = new Set<string>();
  private readonly root: string;
  private readonly createdParents = new Map<string, string>();
  reviewIdentity(repository: string, path: string): string | undefined {
    this.repository(repository);
    const record = this.managed.get(path);
    return record?.repository === repository && record.review ? record.identity : undefined;
  }

  /** Omit head only for PR tracking/offers; restoration must pin the recorded head. */
  reviewBranch(repository: string, path: string, head?: string | null): string | undefined {
    this.repository(repository);
    const record = this.managed.get(path);
    return record?.repository === repository &&
      record.review &&
      (head === undefined || record.review.head === head)
      ? record.review.branch
      : undefined;
  }

  async canAutoRemoveReview(repository: string, path: string, identity: string): Promise<boolean> {
    const record = this.managed.get(path);
    if (record?.repository !== repository || record.identity !== identity || !record.review)
      return false;
    return unchangedReview(this, repository, path, identity, record.review);
  }

  private store: WorktreeStore | undefined;
  private async save(): Promise<void> {
    this.invalidateDisplay();
    await this.store?.save(() => ({
      version: 1,
      repositories: [...this.repositories.keys(), ...this.unavailableRepositories],
      registrations: [...this.registrations].map(([path, id]) => ({ path, id })),
      pendingRemovals: [...this.pendingRemovals.values()],
      parents: [...this.createdParents].map(([path, identity]) => ({ path, identity })),
      managed: [...this.managed].map(([path, ownership]) => ({ path, ...ownership })),
    }));
  }

  private readonly panels = new WorktreePanelFacts({
    launchIdentity: (repository, path) => this.launchIdentity(repository, path),
    fetchFacts: (repository) => this.fetchState.facts(repository),
    now: () => Date.now(),
  });
  private readonly fetchState = new WorktreeFetchState({
    repository: (path) => this.repository(path),
    validateBranch: (repository, branch) => this.validateBranch(repository, branch),
    invalidatePanels: () => {
      this.panels.invalidate();
    },
    now: () => Date.now(),
  });
  private readonly mergePolicy = new WorktreeMergePolicy({
    checkRemovalIdentity: (repository, path, identity) =>
      this.checkRemovalIdentity(repository, path, identity),
    mergedDefault: (repository, refresh) => this.mergedDefault(repository, refresh),
    validateBranch: (repository, branch) => this.validateBranch(repository, branch),
    listWorktrees: (repository) => this.registeredWorktrees(repository),
    changes: (repository, path, identity) => this.changes(repository, path, identity),
    forgeRemote: (repository) => this.forgeRemote(repository),
    forgeProviderFor: (repository, path, remote) => this.forgeProviderFor(repository, path, remote),
    fetchFacts: (repository) => this.fetchState.facts(repository),
  });
  private readonly branchCleanup = new WorktreeBranchCleanup({
    validateBranch: (repository, branch) => this.validateBranch(repository, branch),
    listWorktrees: (repository) => this.registeredWorktrees(repository),
  });

  async panelFacts(repository: string, worktree: string): Promise<GitPanelFacts> {
    return this.panels.panelFacts(repository, worktree);
  }
  async mergedDefault(repository: string, refresh = false): Promise<string> {
    return this.fetchState.mergedDefault(repository, refresh);
  }
  mergedFetchTime(repository: string): number | undefined {
    return this.fetchState.mergedFetchTime(repository);
  }
  async canAutoRemove(repository: string, path: string, identity: string): Promise<boolean> {
    return this.mergePolicy.canAutoRemove(repository, path, identity);
  }
  async mergedCommit(repository: string, tree: Worktree, base: string): Promise<boolean> {
    return this.mergePolicy.mergedCommit(repository, tree, base);
  }
  async deleteMergedBranch(repository: string, branch: string, head: string): Promise<void> {
    return withGitMutation(() => this.branchCleanup.deleteMergedBranch(repository, branch, head));
  }
  async deleteMergedBranches(
    repository: string,
    branches: readonly { branch: string; head: string }[],
  ): Promise<readonly string[]> {
    return withGitMutation(() => this.branchCleanup.deleteMergedBranches(repository, branches));
  }

  /** Call after app.whenReady(), passing app.getPath("userData"). */
  /** `protect` applies before saved repositories load, so a conflicting one is dropped. */
  static async open(
    userData: string,
    root?: string,
    protect: readonly string[] = [],
    provider: ForgeProviderFactory = () => undefined,
  ): Promise<WorktreeService> {
    validatePath(userData);
    const service = new WorktreeService(root, provider);
    for (const path of protect) await service.protect(path);
    const stateFile = join(resolve(userData), "worktrees.json");
    await service.load(stateFile);
    service.store = new WorktreeStore(stateFile);
    return service;
  }

  private async load(stateFile: string): Promise<void> {
    const store = new WorktreeStore(stateFile);
    const state = await store.read();
    if (!state) return;
    for (const entry of state.registrations ?? []) this.registrations.set(entry.path, entry.id);
    for (const path of state.repositories) this.unavailableRepositories.add(path);
    for (const path of state["repositories"]) {
      try {
        if ((await realpath(path)) !== path) continue;
        const hasSavedIdentity = this.registrations.has(path);
        await this.addRepository(path);
        if (!hasSavedIdentity) this.legacyRegistrations.add(path);
      } catch {
        // Omit unusable registrations, but retain their unknown retry membership.
      }
    }
    for (const entry of state["managed"]) {
      const { path, repository, root, identity } = entry;
      if (!this.repositories.has(repository)) continue;
      try {
        const configured = await realpath(this.root).catch(() => undefined);
        if (root !== configured && root !== dirname(repository)) continue;
        assertInside(root, path);
        if ((await realpath(path)) !== path) continue;
        if (
          !(await this.registeredWorktrees(repository)).some(
            (tree) => tree.path === path && !tree.bare,
          )
        )
          continue;
        if ((await worktreeIdentity(path)) !== identity) continue;
        this.managed.set(path, {
          repository,
          root,
          identity,
          ...(entry.directoryIdentity ? { directoryIdentity: entry.directoryIdentity } : {}),
          ...(entry.review ? { review: entry.review } : {}),
        });
      } catch {
        // A stored record is only a claim: stale or redirected paths lose ownership.
      }
    }
    for (const parent of state.parents ?? []) {
      try {
        assertInside(await realpath(this.root), parent.path);
        if ((await parentIdentity(parent.path)) === parent.identity)
          this.createdParents.set(parent.path, parent.identity);
      } catch {
        // Missing, replaced and redirected parent records grant no pruning authority.
      }
    }
    this.store = store;
    for (const entry of state.pendingRemovals ?? []) {
      if (
        !this.repositories.has(entry.repository) &&
        !this.unavailableRepositories.has(entry.repository)
      )
        continue;
      this.pendingRemovals.set(entry.path, entry);
    }
    await this.save();
  }

  private reconciledRemovals = false;

  /** Run once after windows and saved sessions are ready, independently of quit. */
  async reconcileRemovals(cancelled: () => boolean = () => false): Promise<void> {
    if (this.reconciledRemovals || this.pendingRemovals.size === 0) return;
    this.reconciledRemovals = true;
    const deadline = Date.now() + 5000;
    const remaining = () => (cancelled() ? 0 : deadline - Date.now());
    for (const entry of [...this.pendingRemovals.values()]) {
      if (remaining() <= 0) break;
      await this.retryRemoval(entry.repository, entry.path, remaining).catch(() => undefined);
    }
  }

  constructor(
    root = join(homedir(), ".foom", "worktrees"),
    private readonly provider: ForgeProviderFactory = () => undefined,
  ) {
    validatePath(root);
    this.root = resolve(root);
  }

  private protectedPaths: string[] = [];

  /** Folders that must never sit inside a registered repository, such as Foom config. */
  async protect(path: string): Promise<void> {
    validatePath(path);
    this.protectedPaths.push(await realpath(path).catch(() => resolve(path)));
  }

  /** Whether `path` is inside (or is) a registered repository. */
  async managesPath(path: string): Promise<boolean> {
    const target = await realpath(path).catch(() => resolve(path));
    return [...this.repositories.keys()].some((repository) => within(repository, target));
  }

  private refuseProtected(path: string): void {
    if (this.protectedPaths.some((entry) => within(path, entry) || within(entry, path)))
      throw new Error("Foom config cannot be inside a repository Foom manages");
  }

  async addRepository(path: string): Promise<Repository> {
    validatePath(path);
    const cwd = await realpath(resolve(path));
    // Never run repository git commands inside the agent-writable config folder.
    this.refuseProtected(cwd);
    if ((await git(cwd, ["rev-parse", "--is-inside-work-tree"])).trim() !== "true") {
      throw new Error("Repository must be a Git work tree");
    }
    const top = await realpath((await git(cwd, ["rev-parse", "--show-toplevel"])).slice(0, -1));
    this.refuseProtected(top);
    const repository = Object.freeze({ path: top, name: basename(top) });
    await this.saveRegistration(top, repository);
    return repository;
  }

  /** Forget registration and creation history, leaving every checkout on disk. */
  async removeRepository(path: string): Promise<void> {
    await this.saveRegistration(path);
  }

  private async saveRegistration(path: string, repository?: Repository): Promise<void> {
    let registration = this.registrations.get(path) ?? randomUUID();
    const commit = () => {
      this.invalidateDisplay(path);
      if (repository) {
        this.repositories.set(path, repository);
        this.registrations.set(path, registration);
        this.unavailableRepositories.delete(path);
      } else {
        for (const [tree, entry] of this.managed) {
          if (entry.repository === path) this.managed.delete(tree);
        }
        for (const [tree, entry] of this.pendingRemovals) {
          if (entry.repository === path) this.pendingRemovals.delete(tree);
        }
        this.repositories.delete(path);
        this.registrations.delete(path);
        this.legacyRegistrations.delete(path);
      }
    };
    if (!this.store) {
      if (!repository) this.repository(path);
      commit();
      return;
    }
    await this.store.save(() => {
      registration = this.registrations.get(path) ?? registration;
      // Build against the last committed state inside the persistence queue.
      // Failed writes never publish a speculative registration or lose history.
      const repositories = new Map(this.repositories);
      if (repository) repositories.set(path, repository);
      else {
        this.repository(path);
        repositories.delete(path);
      }
      return {
        version: 1,
        repositories: [...new Set([...repositories.keys(), ...this.unavailableRepositories])],
        registrations: [...repositories.keys()].map((key) => ({
          path: key,
          id: key === path ? registration : this.registrationIdentity(key),
        })),
        pendingRemovals: [...this.pendingRemovals.values()].filter(
          (entry) => repository || entry.repository !== path,
        ),
        parents: [...this.createdParents].map(([path, identity]) => ({ path, identity })),
        managed: [...this.managed]
          .filter(([, entry]) => repository || entry.repository !== path)
          .map(([path, ownership]) => ({ path, ...ownership })),
      };
    }, commit);
  }

  /** Where worktrees go when they don't sit next to their repository. */
  get worktreeRoot(): string {
    return this.root;
  }

  listRepositories(): readonly Repository[] {
    return [...this.repositories.values()];
  }

  private repository(path: string): Repository {
    const repository = this.repositories.get(path);
    if (!repository) throw new Error("Repository has not been added");
    return repository;
  }

  async watchPaths(repositoryPath: string, installedCommon?: string): Promise<readonly string[]> {
    this.repository(repositoryPath);
    if (installedCommon !== undefined) return inventoryWatchPaths(installedCommon);
    const output = await git(repositoryPath, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    const common = output.slice(0, -1);
    validatePath(common);
    if (!isAbsolute(common)) throw new Error("Invalid Git common directory");
    return inventoryWatchPaths(await realpath(common));
  }

  private async registeredWorktrees(
    repositoryPath: string,
    timeout = 30_000,
  ): Promise<readonly Worktree[]> {
    const repository = this.repository(repositoryPath);
    const output = await git(repository.path, ["worktree", "list", "--porcelain", "-z"], timeout);
    const trees: Worktree[] = await Promise.all(
      output
        .split("\0\0")
        .filter(Boolean)
        .map(async (record) => {
          const fields = record.split("\0");
          const field = (name: string): string | undefined =>
            fields.find((value) => value.startsWith(`${name} `))?.slice(name.length + 1);
          const path = field("worktree");
          const head = field("HEAD");
          const bare = fields.includes("bare");
          if (!path || (!head && !bare)) throw new Error("Invalid Git worktree record");
          return {
            path: resolve(path),
            head: head ?? null,
            bare,
            branch: field("branch")?.replace(/^refs\/heads\//u, "") ?? null,
            locked: fields.some((value) => value === "locked" || value.startsWith("locked ")),
            prunable: fields.some((value) => value === "prunable" || value.startsWith("prunable ")),
            managed: await this.isManaged(repository.path, resolve(path)),
          };
        }),
    );
    const primary = trees[0];
    if (
      primary &&
      !primary.bare &&
      !trees.some(({ path }) => path === repository.path) &&
      (await this.hasSeparatePrimaryDirectory(repository.path, primary.path, timeout))
    ) {
      trees[0] = {
        ...primary,
        path: repository.path,
        managed: await this.isManaged(repository.path, repository.path),
      };
    }
    return trees;
  }

  private async hasSeparatePrimaryDirectory(
    repository: string,
    listed: string,
    timeout: number | undefined,
  ): Promise<boolean> {
    // Git may print the metadata location as the first worktree when the
    // registered primary checkout uses a .git pointer to separate metadata.
    const marker = await lstat(join(repository, ".git")).catch(() => undefined);
    if (!marker?.isFile()) return false;
    const output = await git(
      repository,
      [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
        "--absolute-git-dir",
        "--show-toplevel",
      ],
      timeout,
    ).catch(() => "");
    const [common, directory, top, extra] = output.slice(0, -1).split("\n");
    if (!common || common !== directory || !top || extra !== undefined) return false;
    const [metadata, root] = await Promise.all([
      realpath(common).catch(() => undefined),
      realpath(top).catch(() => undefined),
    ]);
    return root === repository && (metadata === listed || metadata === join(listed, ".git"));
  }

  /** Presentation includes persisted failures; these rows never grant Git membership. */
  async listWorktrees(repositoryPath: string): Promise<readonly Worktree[]> {
    const trees = [...(await this.registeredWorktrees(repositoryPath))];
    for (const entry of this.pendingRemovals.values()) {
      if (entry.repository === repositoryPath && !trees.some((tree) => tree.path === entry.path))
        trees.push({
          path: entry.path,
          head: null,
          bare: false,
          branch: null,
          locked: false,
          prunable: true,
          managed: false,
          removalFailed: true,
        });
    }
    return trees;
  }

  // Only sidebar presentation reads use these snapshots. Any operation that
  // grants authority uses registeredWorktrees and checkoutIdentity directly.
  private readonly display = new Map<string, DisplaySnapshot>();

  invalidateDisplay(repository?: string, refsOnly = false): void {
    if (repository === undefined) this.display.clear();
    else {
      const entry = this.display.get(repository);
      if (entry && refsOnly) entry.refsChanged = true;
      else this.display.delete(repository);
    }
    this.panels.invalidate();
  }

  private displaySnapshot(repository: string, unwatched = false) {
    this.repository(repository);
    const cached = this.display.get(repository);
    if (cached && !cached.refsChanged && (!unwatched || performance.now() < cached.fallbackUntil))
      return cached;
    const identities = new Map<string, DisplayIdentity>();
    const markers = new Map<string, boolean>();
    const trees = this.listWorktrees(repository).then(async (listed) => {
      const rows = await Promise.all(
        listed.map(async (row) => {
          if (row.bare || row.removalFailed) return row;
          const marker = join(row.path, ".git");
          // Git permits a locked checkout to be absent and a broken gitfile to exist.
          const present = await displayMarkerPresent(marker);
          markers.set(marker, present);
          return present || row.locked || row.prunable ? row : { ...row, prunable: true };
        }),
      );
      if (cached) {
        await Promise.all(
          rows.map(async (row) => {
            const existing = cached.identities.get(row.path);
            if (!existing?.verified || existing.row !== JSON.stringify(row)) return;
            if (
              unwatched &&
              (await worktreeIdentity(row.path).catch(() => undefined)) !== (await existing.result)
            )
              return;
            identities.set(row.path, existing);
          }),
        );
      }
      if (unwatched) entry.fallbackUntil = performance.now() + unwatchedDisplayIntervalMs;
      return rows;
    });
    const entry: DisplaySnapshot = {
      trees,
      markers,
      refsChanged: false,
      fallbackUntil: unwatched ? Infinity : 0,
      identities,
      common: undefined,
    };
    this.display.set(repository, entry);
    void trees.catch(() => {
      if (this.display.get(repository) === entry) this.display.delete(repository);
    });
    return entry;
  }

  async validateDisplaySnapshot(
    repository: string,
    expected?: readonly Worktree[],
  ): Promise<boolean> {
    const cached = this.display.get(repository);
    if (!cached || cached.refsChanged) return false;
    const rows = await cached.trees;
    if (expected && rows !== expected) return false;
    // Moving a checkout on disk leaves Git's watched administration directories untouched.
    const changed = await Promise.all(
      [...cached.markers].map(
        async ([path, present]) => (await displayMarkerPresent(path)) !== present,
      ),
    );
    const latest = this.display.get(repository);
    if (!latest || latest.refsChanged || latest !== cached) return false;
    if (changed.includes(true)) {
      this.invalidateDisplay(repository);
      return false;
    }
    return true;
  }

  async displayWorktrees(repository: string, unwatched = false): Promise<readonly Worktree[]> {
    await this.validateDisplaySnapshot(repository);
    return this.displaySnapshot(repository, unwatched).trees;
  }

  async displayIdentity(repository: string, path: string): Promise<string> {
    const snapshot = this.displaySnapshot(repository);
    const rows = await snapshot.trees;
    const cached = snapshot.identities.get(path);
    if (cached) return cached.result;
    const row = JSON.stringify(rows.find((tree) => tree.path === path));
    const dependencies = { listWorktrees: () => snapshot.trees, git, validatePath, realpath };
    const displayCommon = () =>
      (snapshot.common ??= gitCommonDirectory(dependencies, repository).catch((error: unknown) => {
        snapshot.common = undefined;
        throw error;
      }));
    const result = checkoutIdentity({ ...dependencies, displayCommon }, repository, path, true);
    const entry = { row, result, verified: false };
    snapshot.identities.set(path, entry);
    try {
      const identity = await result;
      entry.verified = true;
      return identity;
    } catch (error) {
      if (snapshot.identities.get(path)?.result === result) snapshot.identities.delete(path);
      throw error;
    }
  }

  private async isManaged(repository: string, path: string): Promise<boolean> {
    const ownership = this.managed.get(path);
    if (ownership?.repository !== repository) return false;
    try {
      if ((await worktreeIdentity(path)) === ownership.identity) return true;
    } catch {
      // Missing or unreadable metadata cannot establish ownership.
    }
    this.managed.delete(path);
    await this.save();
    return false;
  }

  async validateBranch(repositoryPath: string, branch: string): Promise<void> {
    this.repository(repositoryPath);
    if (!branch || branch.startsWith("-") || /[\\:\0]/u.test(branch))
      throw new Error("Invalid branch name");
    let checked: string;
    try {
      checked = await git(repositoryPath, ["check-ref-format", "--branch", branch]);
    } catch {
      throw new Error("Invalid branch name. Use a Git branch name such as feat/my-task.");
    }
    if (checked.trimEnd() !== branch) throw new Error("Branch shorthand is not allowed");
  }

  /** Main-only snapshot for an explicitly confirmed removal, including external trees. */
  async removalIdentity(repositoryPath: string, path: string): Promise<string> {
    return checkoutIdentity(
      { listWorktrees: this.registeredWorktrees.bind(this), git, validatePath, realpath },
      repositoryPath,
      path,
      false,
    );
  }

  /** Validate any selected checkout belonging to an added repository. */
  async launchIdentity(repositoryPath: string, path: string, purpose?: "forge"): Promise<string> {
    return checkoutIdentity(
      { listWorktrees: this.registeredWorktrees.bind(this), git, validatePath, realpath },
      repositoryPath,
      path,
      true,
      purpose,
    );
  }

  /** Prune only Git's recorded checkout; no caller-selected recursive deletion. */
  async pruneWorktree(repositoryPath: string, path: string): Promise<void> {
    return withGitMutation(async () => {
      this.repository(repositoryPath);
      const tree = (await this.registeredWorktrees(repositoryPath)).find(
        (entry) => entry.path === path,
      );
      if (!tree || !tree.prunable || tree.locked || tree.bare || path === repositoryPath)
        throw new ApplicationError("prune-unsafe");
      const checkFolder = async (): Promise<string | undefined> => {
        try {
          assertInside(this.root, tree.path);
          // Check every component, including the root's ancestors and the final folder.
          let current = parse(tree.path).root;
          for (const part of relative(current, tree.path).split(sep)) {
            current = join(current, part);
            const entry = await lstat(current, { bigint: true }).catch((error: unknown) => {
              if (record(error) && error["code"] === "ENOENT") return undefined;
              throw error;
            });
            if (!entry) return undefined;
            if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error("Unsafe folder");
          }
          const root = await realpath(this.root);
          const canonical = await realpath(tree.path);
          assertInside(root, canonical);
          if (canonical !== tree.path) throw new Error("Redirected folder");
          const gitEntry = await lstat(join(tree.path, ".git")).catch((error: unknown) => {
            if (record(error) && error["code"] === "ENOENT") return undefined;
            throw error;
          });
          if (gitEntry) throw new Error("Git entry remains");
          const entry = await lstat(tree.path, { bigint: true });
          return [entry.dev, entry.ino, entry.birthtimeNs].map(String).join(":");
        } catch {
          throw new ApplicationError("prune-unsafe");
        }
      };
      const identity = await checkFolder();
      await git(repositoryPath, ["worktree", "prune"]);
      // Recheck after the subprocess; prune must never turn a new checkout into a deletion.
      if ((await checkFolder()) !== identity) throw new ApplicationError("prune-unsafe");
      if (identity !== undefined) await rm(tree.path, { recursive: true });
      this.managed.delete(tree.path);
      await this.save();
    });
  }

  /** Broken-row cleanup never recursively deletes an uninspectable directory. */
  async cleanupBrokenWorktree(repository: string, path: string): Promise<void> {
    return withGitMutation(async () => {
      this.repository(repository);
      if (this.pendingRemovals.has(path)) return this.retryRemoval(repository, path);
      const trees = await this.registeredWorktrees(repository);
      const selected = trees.find((tree) => tree.path === path);
      if (!selected?.prunable || selected.locked || selected.bare || path === repository)
        throw new ApplicationError("prune-unsafe");
      assertInside(await realpath(this.root), resolve(path));
      // Prune is repository-wide. Prove every prunable admin record safe before
      // invoking it, including worktrees whose checkout directory is already gone.
      const common = (
        await cleanupGit(repository, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
      ).trimEnd();
      const validate = async () => {
        const admins = await readdir(join(common, "worktrees"));
        let found = false;
        for (const name of admins) {
          const admin = join(common, "worktrees", name);
          const checkout = resolve(
            dirname((await readFile(join(admin, "gitdir"), "utf8")).trimEnd()),
          );
          if (!trees.some((tree) => tree.prunable && tree.path === checkout)) continue;
          if (checkout === path) found = true;
          await this.checkCleanupState(repository, admin);
          await this.checkCleanupEvidence(repository, admin);
          const read = (args: string[]) => cleanupGit(repository, ["--git-dir", admin, ...args]);
          const index = await read(["ls-files", "-v", "--stage", "-z"]);
          // Without a checkout marker there is no trustworthy status snapshot. Keep
          // any nonempty index, including staged blobs, gitlinks and sparse entries.
          if (
            index ||
            (await read(["rev-list", "--count", "HEAD", "--not", "--remotes"])).trim() !== "0"
          )
            throw new ApplicationError("prune-unsafe");
        }
        if (!found) throw new ApplicationError("prune-unsafe");
      };
      await validate();
      // rmdir is deliberately nonrecursive: new or undisclosed contents fail closed.
      // Reuse the canonical/symlink/marker guards of prune without its rm path by
      // first requiring the directory to be absent. Only an empty directory may go.
      if (await exists(path)) {
        if ((await realpath(path)) !== path || !(await lstat(path)).isDirectory())
          throw new ApplicationError("prune-unsafe");
        await walkCleanupDirectory(path, true);
        await rmdir(path);
      }
      await validate();
      await git(repository, ["worktree", "prune"]);
      this.managed.delete(path);
      await this.save();
    });
  }

  private async checkRemovalIdentity(
    repositoryPath: string,
    path: string,
    identity: string,
  ): Promise<void> {
    if ((await this.removalIdentity(repositoryPath, path)) !== identity)
      throw new RemovalError("identity_changed");
    const tree = (await this.registeredWorktrees(repositoryPath)).find(
      (item) => item.path === path,
    );
    if (tree?.branch === null) {
      const refs = await git(path, [
        "-c",
        "core.commitGraph=false",
        "for-each-ref",
        "--contains=HEAD",
        "--format=%(refname)",
        "--",
        // Worktree-private refs disappear with the checkout. Require an
        // allowlisted shared namespace that survives removal.
        "refs/heads/",
        "refs/remotes/",
        "refs/tags/",
      ]);
      if (!refs.trim()) throw new RemovalError("detached_head");
    }
  }

  // Background status reads must not refresh/write the index while removal is
  // deleting per-worktree Git metadata. --no-optional-locks keeps them read-only.
  // Disable status caches so they cannot hide changes from a removal snapshot.
  async changes(
    repositoryPath: string,
    path: string,
    identity?: string,
    encoding: "utf8" | "latin1" = "utf8",
  ): Promise<string> {
    const expected = identity ?? (await this.removalIdentity(repositoryPath, path));
    await this.checkRemovalIdentity(repositoryPath, path, expected);
    const args = [
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.untrackedCache=false",
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
    ];
    return git(path, args, undefined, undefined, false, encoding);
  }

  /** A fresh config-neutral status snapshot for group cleanup, never explicit removal. */
  async cleanupStatus(
    repository: string,
    path: string,
    identity?: string,
    head?: string | null,
    inspectReflogs = false,
    historyHead?: string,
    reviewRules?: string,
  ): Promise<string> {
    const expected = identity ?? (await this.removalIdentity(repository, path));
    const read = (args: string[]) => cleanupGit(path, args);
    const expectedHead = head ?? (await read(["rev-parse", "--verify", "HEAD^{commit}"])).trim();
    const index = await read(["ls-files", "-v", "--stage", "-z", "--"]);
    const entries = index.split("\0").filter(Boolean);
    if (entries.some((entry) => /^[a-zS]/.test(entry)))
      throw new Error("Index flags can hide tracked changes and prevent cleanup");
    if (
      entries.some((entry) => entry.slice(2).startsWith("160000 ")) ||
      (await exists(join(path, ".gitmodules")))
    )
      throw new Error("Submodules prevent cleanup");
    await this.checkCleanupState(path);
    await this.checkCleanupEvidence(path, undefined, inspectReflogs, historyHead);
    const readStatus = () =>
      read([
        ...(reviewRules ? ["-c", "core.excludesFile="] : []),
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--ignored=matching",
        "--ignore-submodules=none",
      ]);
    if (reviewRules) await assertReviewRules(path, reviewRules);
    const inspectedStatus = await readStatus();
    const ignored = new Map<string, boolean>();
    const statusRecords = inspectedStatus.split("\0");
    for (let position = 0; position < statusRecords.length; position++) {
      const entry = statusRecords[position];
      if (!entry) continue;
      if (entry.startsWith("!! ")) {
        const name = entry.slice(3);
        const directory = name.endsWith("/");
        const target = resolve(path, directory ? name.slice(0, -1) : name);
        assertInside(path, target);
        ignored.set(target, directory);
      }
      // Porcelain -z rename/copy records have a second, unprefixed source path.
      if (entry.slice(0, 2).includes("R") || entry.slice(0, 2).includes("C")) position++;
    }
    await walkCleanupDirectory(path, true, ignored);
    const paths = entries.map((entry) => entry.slice(entry.indexOf("\t") + 1));
    if (paths.length) {
      const attributes = (
        await cleanupGit(
          path,
          ["check-attr", "-z", "--stdin", "ident", "working-tree-encoding"],
          `${paths.join("\0")}\0`,
        )
      ).split("\0");
      if (attributes.pop() !== "" || attributes.length !== paths.length * 6)
        throw new Error("Cannot inspect tracked content conversions");
      for (let position = 0; position < attributes.length; position += 3) {
        const attribute = attributes[position + 1];
        const value = attributes[position + 2];
        if (
          (attribute !== "ident" && attribute !== "working-tree-encoding") ||
          (value !== "unspecified" && value !== "unset")
        )
          throw new Error("Tracked content conversions prevent cleanup");
      }
    }
    if ((await read(["ls-files", "-v", "--stage", "-z", "--"])) !== index)
      throw new Error("Index changed during cleanup checks");
    await this.checkRemovalIdentity(repository, path, expected);
    if ((await read(["rev-parse", "--verify", "HEAD^{commit}"])).trim() !== expectedHead)
      throw new Error("HEAD changed during cleanup checks");
    // Keep status last: a tracked save during any preceding validation await
    // must be visible to the approved-snapshot comparison next to Git removal.
    if (reviewRules) await assertReviewRules(path, reviewRules);
    const changes = await readStatus();
    if (changes !== inspectedStatus) throw new Error("Status changed during cleanup checks");
    const records = changes.split("\0").filter(Boolean);
    // A case-sensitive read exposes names hidden by core.ignorecase. Refuse
    // collisions rather than interpreting which spelling represents tracked data.
    const tracked = new Set(paths.map((path) => path.toLowerCase()));
    if (
      records.some(
        (entry) =>
          (entry.startsWith("?? ") || entry.startsWith("!! ")) &&
          tracked.has(entry.slice(3).toLowerCase()),
      )
    )
      throw new Error("Case-colliding paths prevent cleanup");
    return changes;
  }

  /** New cleanup reads cannot redirect status; additional candidates must retain private history. */
  private async checkCleanupEvidence(
    path: string,
    gitDirectory?: string,
    inspectReflogs = true,
    historyHead?: string,
  ): Promise<void> {
    const read = (args: string[]) =>
      cleanupGit(path, [...(gitDirectory ? ["--git-dir", gitDirectory] : []), ...args]);
    const locations = gitDirectory
      ? [gitDirectory]
      : (await read(["rev-parse", "--absolute-git-dir", "--show-toplevel"])).trimEnd().split("\n");
    const admin = locations[0];
    if (!admin || (!gitDirectory && locations.length !== 2))
      throw new Error("Cannot inspect cleanup directory");
    if (await exists(join(admin, "config.worktree")))
      throw new Error("Worktree configuration prevents cleanup");
    const config = await read(["config", "--null", "--list"]);
    const settings = config
      .split("\0")
      .filter(Boolean)
      .map((entry) => {
        const newline = entry.indexOf("\n");
        return {
          key: (newline < 0 ? entry : entry.slice(0, newline)).toLowerCase(),
          value: newline < 0 ? undefined : entry.slice(newline + 1),
        };
      });
    const disabled = (value: string | undefined) =>
      value !== undefined && ["", "0", "no", "off", "false"].includes(value.trim().toLowerCase());
    if (settings.some(({ key, value }) => key === "core.sparsecheckout" && !disabled(value)))
      throw new Error("Sparse checkouts prevent cleanup");
    if (
      settings.some(
        ({ key, value }) =>
          key === "core.worktree" ||
          key.startsWith("filter.") ||
          (key === "extensions.worktreeconfig" && !disabled(value)) ||
          (key === "core.bare" && !disabled(value)),
      )
    )
      throw new Error("Repository configuration prevents cleanup");
    if (!gitDirectory) {
      const top = locations[1];
      if (!top || (await realpath(top)) !== path)
        throw new Error("Cleanup directory is redirected");
    }
    // Ordinary clean branch cleanup retains its established merge-evidence policy.
    // Detached/leftover cleanup and broken-row pruning additionally protect reflogs.
    if (!inspectReflogs) return;
    const logs = join(admin, "logs");
    // A missing HEAD log is not evidence of an empty history (logging can be disabled).
    const files = await walkCleanupDirectory(logs, false);
    if (!files.includes(join(logs, "HEAD"))) throw new Error("Missing worktree HEAD reflog");
    const commits = new Set<string>();
    let remaining = 4 * 1024 * 1024;
    if (historyHead) {
      // Root refs (ORIG_HEAD, FETCH_HEAD, custom uppercase refs) are private to
      // a linked checkout and are not included by for-each-ref. Unknown root
      // metadata cannot establish that there is no history to lose.
      const entries = await readdir(admin);
      if (entries.some((name) => name.endsWith(".lock")))
        throw new Error("A Git operation prevents review cleanup");
      for (const name of entries.filter((name) => /^[A-Z_]+$/u.test(name))) {
        const contents = await readOwnedFile(join(admin, name), remaining, async (target) => {
          const entry = await lstat(target);
          if (!entry.isFile() || entry.isSymbolicLink()) throw new Error("Unsafe root ref");
        });
        remaining -= Buffer.byteLength(contents);
        if (!contents || !contents.endsWith("\n")) throw new Error("Incomplete root ref");
        for (const line of contents.trimEnd().split("\n")) {
          const match = /^([a-f0-9]{40}|[a-f0-9]{64})(?:\s|$)/u.exec(line);
          if (!match?.[1]) throw new Error("Unknown root ref metadata");
          if (!/^0+$/.test(match[1])) commits.add(match[1]);
        }
      }
    }
    for (const file of files) {
      const contents = await readOwnedFile(file, remaining, async (target) => {
        const entry = await lstat(target);
        if (!entry.isFile() || entry.isSymbolicLink()) throw new Error("Unsafe reflog");
      });
      remaining -= Buffer.byteLength(contents);
      if (!contents || !contents.endsWith("\n")) throw new Error("Incomplete worktree reflog");
      for (const line of contents.trimEnd().split("\n")) {
        const match = /^([a-f0-9]{40}|[a-f0-9]{64}) ([a-f0-9]{40}|[a-f0-9]{64}) /.exec(line);
        if (!match || match[1]?.length !== match[2]?.length)
          throw new Error("Invalid worktree reflog");
        for (const oid of match.slice(1)) if (!/^0+$/.test(oid)) commits.add(oid);
      }
    }
    if (historyHead !== undefined && !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(historyHead))
      throw new Error("Invalid review history head");
    // Bound argument size on Windows as well as the filesystem reads above.
    const revisions = [...commits];
    for (let start = 0; start < revisions.length; start += 128) {
      if (
        (
          await read([
            "rev-list",
            "--count",
            ...revisions.slice(start, start + 128),
            "--not",
            ...(historyHead ? [historyHead] : ["--remotes"]),
            "--",
          ])
        ).trim() !== "0"
      )
        throw new Error("Unpushed worktree reflog commits prevent cleanup");
    }
  }

  private async checkCleanupState(path: string, gitDirectory?: string): Promise<void> {
    const read = (args: string[]) =>
      cleanupGit(path, [...(gitDirectory ? ["--git-dir", gitDirectory] : []), ...args]);
    if (
      (
        await read([
          "for-each-ref",
          "--format=%(refname)",
          "refs/worktree/",
          "refs/bisect/",
          "refs/rewritten/",
        ])
      ).trim()
    )
      throw new Error("Worktree-private refs prevent cleanup");
    const names = [
      "MERGE_HEAD",
      "CHERRY_PICK_HEAD",
      "REVERT_HEAD",
      "rebase-merge",
      "rebase-apply",
      "sequencer",
      "BISECT_LOG",
      "BISECT_START",
    ];
    const paths = (
      await read([
        "rev-parse",
        "--path-format=absolute",
        ...names.flatMap((name) => ["--git-path", name]),
      ])
    )
      .trimEnd()
      .split("\n");
    if (paths.length !== names.length) throw new Error("Cannot inspect Git operation state");
    if ((await Promise.all(paths.map(exists))).some(Boolean))
      throw new Error("An in-progress Git operation prevents cleanup");
  }

  /** Extra guards for newly eligible detached and leftover-only cleanup. */
  async cleanupChanges(
    repository: string,
    path: string,
    identity?: string,
    head?: string | null,
  ): Promise<string> {
    const expected = identity ?? (await this.removalIdentity(repository, path));
    const expectedHead =
      head ?? (await cleanupGit(path, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
    assertInside(await realpath(this.root), await realpath(path));
    const unpushed = (
      await cleanupGit(path, ["rev-list", "--count", "HEAD", "--not", "--remotes", "--"])
    ).trim();
    if (unpushed !== "0") throw new Error("Unpushed commits prevent cleanup");
    const changes = await this.cleanupStatus(repository, path, expected, expectedHead, true);
    // No asynchronous work after cleanupStatus's final status read.
    if (
      changes
        .split("\0")
        .some((entry) => entry && !entry.startsWith("?? ") && !entry.startsWith("!! "))
    )
      throw new Error("Tracked changes prevent cleanup");
    return changes;
  }

  /** Local refs only: the branch field never waits on the network. */
  async branches(repositoryPath: string): Promise<BranchInventory> {
    const repository = this.repository(repositoryPath);
    const [head, locals, remotes, trees] = await Promise.all([
      git(repository.path, ["symbolic-ref", "--quiet", "--short", "HEAD"]).then(
        (output) => output.trim() || null,
        () => null,
      ),
      git(repository.path, ["for-each-ref", "--format=%(refname)", "--", "refs/heads/"]),
      git(repository.path, ["remote"]),
      this.registeredWorktrees(repository.path),
    ]);
    const remote = pickRemote(remotes);
    const remoteRefs = remote
      ? await git(repository.path, [
          "for-each-ref",
          "--format=%(refname)",
          "--",
          `refs/remotes/${remote}/`,
        ])
      : "";
    return {
      head,
      local: refNames(locals, "refs/heads/").map((name) => ({
        name,
        worktree: trees.find((tree) => tree.branch === name)?.path ?? null,
      })),
      remote: remote ?? null,
      remoteBranches: refNames(remoteRefs, `refs/remotes/${remote ?? ""}/`).filter(
        (name) => name !== "HEAD",
      ),
    };
  }

  private async forgeProviderFor(repository: string, path: string, remote: string) {
    return forgeProviderFor(
      this,
      this.provider,
      this.repository.bind(this),
      repository,
      path,
      remote,
    );
  }

  /** Resolve only an open same-repository PR; the selected host still validates Git refs. */
  async adoptionBranch(repository: string, number: number): Promise<string> {
    this.repository(repository);
    const origin = await this.forgeRemote(repository);
    const head =
      origin === undefined
        ? undefined
        : await (await this.forgeProviderFor(repository, repository, origin))?.resolve?.(number);
    if (!head) throw new ControlError("forge_unavailable");
    if (head.state !== "OPEN") throw new ControlError("pr_not_open");
    if (!head.sameRepository) throw new ControlError("pr_from_fork");
    if (!forgeBranch(head.branch)) throw new ControlError("invalid_branch");
    await this.validateBranch(repository, head.branch);
    return head.branch;
  }

  /** Only main-owned unused checkouts can be reused; no caller supplies a remote or path. */
  async adoptWorktree(
    repositoryPath: string,
    number: number,
    unused: readonly { path: string; identity: string }[],
    revalidate: (path?: string, branch?: string) => void,
    location: "root" | "adjacent" = "root",
    review = false,
  ): Promise<{ path: string; branch: string; identity: string }> {
    return withGitMutation(
      async () => {
        this.repository(repositoryPath);
        return adoptWorktree(
          this,
          this.forgeProviderFor.bind(this),
          repositoryPath,
          number,
          unused,
          revalidate,
          location,
          review,
        );
      },
      { network: true },
    );
  }

  /** Create or reuse a checkout after validating the repository and branch. */
  async createWorktree(
    repositoryPath: string,
    branch: string,
    options: CreateWorktreeOptions = {},
  ): Promise<CreatedWorktree> {
    return withGitMutation(async () => {
      const refs = options.detachedHead ? await reviewRefs(repositoryPath) : undefined;
      const result = await createWorktree(
        {
          root: this.root,
          createdParents: this.createdParents,
          managed: this.managed,
          repository: this.repository.bind(this),
          validateBranch: this.validateBranch.bind(this),
          listWorktrees: this.registeredWorktrees.bind(this),
          save: this.save.bind(this),
        },
        repositoryPath,
        branch,
        options,
      );
      if (options.detachedHead && refs !== undefined) {
        const record = this.managed.get(result.path);
        if (!record) throw new Error("Missing creation record");
        const exclusions = await reviewExclusions(result.path).catch(() => undefined);
        record.review = {
          head: options.detachedHead,
          branch: options.reviewBranch ?? branch,
          refs,
          ...(exclusions ? { exclusions } : {}),
        };
        await this.save();
      }
      return result;
    });
  }

  /** Local remote metadata only; no fetch or credential lookup. */
  async forgeRemote(repository: string): Promise<string | undefined> {
    const remote = pickRemote(await git(repository, ["remote"]));
    if (!remote) return undefined;
    return (await git(repository, ["config", "--get", `remote.${remote}.url`])).trim();
  }

  async removeWorktree(
    repositoryPath: string,
    path: string,
    force = false,
    identity?: string,
    beforeRemove?: () => Promise<void>,
  ): Promise<void> {
    const repository = this.repository(repositoryPath);
    validatePath(path);
    const resolved = resolve(path);
    const expected = identity ?? (await this.removalIdentity(repositoryPath, resolved));
    await this.checkRemovalIdentity(repositoryPath, resolved, expected);
    if (!force) {
      const changes = await this.changes(repositoryPath, resolved, expected);
      if (changes) throw new RemovalError(changes.startsWith("?? ") ? "untracked_files" : "dirty");
    }
    // Callers with an approved snapshot must validate after the identity await,
    // immediately before Git. Direct callers keep Git's existing dirty policy.
    const creation = this.managed.get(resolved);
    const root = await realpath(this.root).catch(() => undefined);
    if (
      creation?.repository === repositoryPath &&
      creation.root === root &&
      root &&
      resolved !== root &&
      within(root, resolved) &&
      creation.directoryIdentity &&
      (await parentIdentity(resolved)) === creation.directoryIdentity
    ) {
      this.pendingRemovals.set(resolved, {
        path: resolved,
        repository: repositoryPath,
        root,
        directoryIdentity: creation.directoryIdentity,
      });
      await this.save();
    }
    // Persistence awaits must precede the final identity and approved-snapshot checks.
    await withGitMutation(async () => {
      await this.checkRemovalIdentity(repositoryPath, resolved, expected);
      await beforeRemove?.();
      // Persist before Git so a crash after unregistration cannot lose retry identity.
      await git(repository.path, [
        "worktree",
        "remove",
        ...(force ? ["--force"] : []),
        "--",
        resolved,
      ]);
    });
    // Git may unregister the checkout despite leaving files behind. Never delete
    // those files in the initial attempt, and never report a partial effect as success.
    try {
      await lstat(resolved);
    } catch (error) {
      if (!record(error) || error["code"] !== "ENOENT") throw new IncompleteRemovalError(resolved);
      this.managed.delete(resolved);
      this.pendingRemovals.delete(resolved);
      await this.pruneCreatedParents(repository.path, resolved);
      await this.save();
      return;
    }
    throw new IncompleteRemovalError(resolved);
  }
  /** Bind group approval to this exact persisted record for the lifetime of its plan. */
  pendingRemovalIdentity(repository: string, path: string): Readonly<PendingRemoval> | undefined {
    const entry = this.pendingRemovals.get(path);
    return entry?.repository === repository ? entry : undefined;
  }

  async retryPlannedRemoval(entry: Readonly<PendingRemoval>): Promise<void> {
    await withGitMutation(() => this.retryRemoval(entry.repository, entry.path, undefined, entry));
  }

  /** One attempt per explicit row action or startup reconcile; never a timer loop. */
  async retryRemoval(
    repository: string,
    path: string,
    remaining: () => number = () => 30_000,
    expected?: Readonly<PendingRemoval>,
  ): Promise<void> {
    const entry = this.pendingRemovals.get(path);
    if (expected && entry !== expected) throw new IncompleteRemovalError(path);
    if (!entry || entry.repository !== repository) {
      console.error("Worktree removal retry refused: not-created-by-foom", path);
      throw new IncompleteRemovalError(path);
    }
    if (this.retrying.has(path)) {
      console.error("Worktree removal retry refused: retry-in-progress", path);
      throw new IncompleteRemovalError(path);
    }
    this.retrying.add(path);
    try {
      if (this.unavailableRepositories.size > 0) throw new RetryRefusal("membership-unavailable");
      this.repository(repository);
      const state = await checkRemovalRetry(entry, this.root, async () => {
        const paths: string[] = [];
        for (const repository of this.repositories.keys()) {
          const timeout = remaining();
          if (timeout <= 0) throw new RetryRefusal("startup-interrupted");
          const output = await git(repository, ["worktree", "list", "--porcelain", "-z"], timeout);
          if (!output) throw new Error("Missing Git worktree inventory");
          for (const record of output.split("\0\0").filter(Boolean)) {
            const path = record
              .split("\0")
              .find((field) => field.startsWith("worktree "))
              ?.slice(9);
            if (!path || !isAbsolute(path)) throw new Error("Invalid Git worktree record");
            paths.push(resolve(path));
          }
        }
        return paths;
      });
      if (remaining() <= 0) throw new RetryRefusal("startup-interrupted");
      if (this.pendingRemovals.get(path) !== entry) throw new RetryRefusal("record-changed");
      if (state === "present") await rm(path, { recursive: true });
      this.pendingRemovals.delete(path);
      this.managed.delete(path);
      const timeout = remaining();
      if (timeout > 0) await this.pruneCreatedParents(repository, path, timeout);
      await this.save();
    } catch (error) {
      const reason = error instanceof RetryRefusal ? error.reason : "inspection-or-delete-failed";
      console.error(`Worktree removal retry refused: ${reason}`, path);
      if (reason === "re-registered" && this.pendingRemovals.get(path) === entry) {
        this.pendingRemovals.delete(path);
        await this.save();
      }
      throw new IncompleteRemovalError(path);
    } finally {
      this.retrying.delete(path);
    }
  }

  private async pruneCreatedParents(
    repository: string,
    path: string,
    timeout = 30_000,
  ): Promise<void> {
    const root = await realpath(this.root).catch(() => undefined);
    if (!root || !within(root, path)) return;
    const trees = await this.registeredWorktrees(repository, timeout);
    for (
      let parent = dirname(path);
      parent !== root && within(root, parent);
      parent = dirname(parent)
    ) {
      const identity = this.createdParents.get(parent);
      if (!identity || trees.some((tree) => tree.path === parent)) break;
      if ((await parentIdentity(parent).catch(() => undefined)) !== identity) {
        this.createdParents.delete(parent);
        break;
      }
      try {
        // No recursive removal: siblings, unknown files and Git markers stop pruning.
        await rmdir(parent);
        this.createdParents.delete(parent);
      } catch (error) {
        if (record(error) && ["ENOTEMPTY", "EEXIST", "ENOENT"].includes(String(error["code"])))
          break;
        throw new IncompleteRemovalError(parent);
      }
    }
  }
}

// Command-scoped overrides: repository configuration cannot suppress evidence.
const cleanupReadOptions = [
  "--no-optional-locks",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "core.ignorecase=false",
  "-c",
  "core.ignoreStat=false",
  "-c",
  "core.trustctime=true",
  "-c",
  "core.checkStat=default",
  "-c",
  "core.fileMode=true",
  "-c",
  "core.symlinks=true",
  "-c",
  "core.autocrlf=false",
  "-c",
  "core.eol=lf",
  "-c",
  "core.attributesFile=",
  "-c",
  "core.commitGraph=false",
  "-c",
  "diff.ignoreSubmodules=none",
  "-c",
  "status.showUntrackedFiles=all",
];
// Source-local configuration still applies and is audited above; user/system
// configuration and system attributes cannot change these cleanup-only reads.
function cleanupGit(path: string, args: string[], input?: string): Promise<string> {
  return git(path, [...cleanupReadOptions, ...args], 30_000, input, true);
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    (error: unknown) => {
      if (record(error) && error["code"] === "ENOENT") return false;
      throw error;
    },
  );
}

function displayMarkerPresent(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  );
}

/** Stream a bounded tree without following symlinks; only Git may exempt ignored folders. */
async function walkCleanupDirectory(
  root: string,
  checkout: boolean,
  ignored: ReadonlyMap<string, boolean> = new Map(),
): Promise<string[]> {
  const files: string[] = [];
  const skipped = new Map<string, string>();
  let remaining = 10_000;
  const walk = async (path: string, depth: number): Promise<void> => {
    if (depth > 64 || --remaining < 0) throw new Error("Cleanup directory walk exceeded its limit");
    const before = await lstat(path);
    if (!before.isDirectory() || before.isSymbolicLink() || (await realpath(path)) !== path)
      throw new Error("Unsafe cleanup directory");
    const directory = await opendir(path);
    for await (const entry of directory) {
      if (--remaining < 0) throw new Error("Cleanup directory walk exceeded its limit");
      // Dirent strings replace invalid filename bytes. Never inspect a different
      // sibling through a lossy name (including a literal replacement character).
      if (
        entry.name.includes("\ufffd") ||
        Buffer.from(entry.name, "utf8").toString("utf8") !== entry.name
      )
        throw new Error("Cannot inspect cleanup directory names");
      if (entry.name.toLowerCase() === ".git") {
        if (checkout && depth === 0) continue;
        throw new Error("Nested repositories prevent cleanup");
      }
      const child = join(path, entry.name);
      const info = await lstat(child);
      if (ignored.get(child) === true) {
        if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(child)) !== child)
          throw new Error("Ignored directory changed during cleanup checks");
        skipped.set(child, [info.dev, info.ino, info.birthtimeMs, info.mtimeMs].join(":"));
      } else if (info.isSymbolicLink()) {
        if (ignored.has(child)) throw new Error("Ignored symlinks prevent cleanup");
        if (!checkout) throw new Error("Symlinked reflogs prevent cleanup");
      } else if (info.isDirectory()) await walk(child, depth + 1);
      else if (info.isFile()) files.push(child);
      else throw new Error("Special files prevent cleanup");
    }
    const after = await lstat(path);
    if (before.dev !== after.dev || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs)
      throw new Error("Cleanup directory changed during inspection");
  };
  await walk(root, 0);
  for (const [path, identity] of skipped) {
    const info = await lstat(path);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      [info.dev, info.ino, info.birthtimeMs, info.mtimeMs].join(":") !== identity
    )
      throw new Error("Ignored directory changed during cleanup checks");
  }
  return files;
}
