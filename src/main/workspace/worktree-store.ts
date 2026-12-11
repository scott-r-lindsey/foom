import { viewChanges } from "../data/view-changes";
import { forgeBranch } from "../control/forge";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { record } from "./worktree-operations";
import { registeredRepositoryPath } from "../repository-path";
import type { WorktreeStoredState } from "./worktree-state.d";

/** Persisted records are claims only; the service validates them against live Git. */
export class WorktreeStore {
  private pendingSave: Promise<void> = Promise.resolve();
  private repositoriesSignature: string | undefined;
  constructor(private readonly stateFile: string) {}
  async read(): Promise<WorktreeStoredState | undefined> {
    let state: unknown;
    try {
      state = JSON.parse(await readFile(this.stateFile, "utf8"));
    } catch {
      // Missing, unreadable or corrupt state never grants ownership or blocks startup.
      return undefined;
    }
    if (
      !record(state) ||
      state["version"] !== 1 ||
      !Array.isArray(state["repositories"]) ||
      !Array.isArray(state["managed"])
    )
      return undefined;

    const restored: WorktreeStoredState = {
      version: 1,
      repositories: state["repositories"].filter(registeredRepositoryPath),
      registrations: Array.isArray(state["registrations"])
        ? state["registrations"].filter(
            (entry): entry is { path: string; id: string } =>
              record(entry) &&
              registeredRepositoryPath(entry["path"]) &&
              typeof entry["id"] === "string" &&
              /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(entry["id"]),
          )
        : [],
      pendingRemovals: Array.isArray(state["pendingRemovals"])
        ? state["pendingRemovals"].filter(
            (entry): entry is NonNullable<WorktreeStoredState["pendingRemovals"]>[number] =>
              record(entry) &&
              registeredRepositoryPath(entry["path"]) &&
              registeredRepositoryPath(entry["repository"]) &&
              registeredRepositoryPath(entry["root"]) &&
              typeof entry["directoryIdentity"] === "string",
          )
        : [],
      parents: Array.isArray(state["parents"])
        ? state["parents"].filter(
            (entry): entry is { path: string; identity: string } =>
              record(entry) &&
              registeredRepositoryPath(entry["path"]) &&
              typeof entry["identity"] === "string",
          )
        : [],
      managed: state["managed"]
        .filter(
          (entry): entry is WorktreeStoredState["managed"][number] =>
            record(entry) &&
            registeredRepositoryPath(entry["path"]) &&
            registeredRepositoryPath(entry["repository"]) &&
            registeredRepositoryPath(entry["root"]) &&
            typeof entry["identity"] === "string",
        )
        .map((entry) => {
          const review: unknown = entry.review;
          return {
            path: entry.path,
            repository: entry.repository,
            root: entry.root,
            identity: entry.identity,
            ...(typeof entry.directoryIdentity === "string"
              ? { directoryIdentity: entry.directoryIdentity }
              : {}),
            ...(record(review) &&
            forgeBranch(review["branch"]) &&
            typeof review["head"] === "string" &&
            /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(review["head"]) &&
            typeof review["refs"] === "string" &&
            review["refs"].length <= 1024 * 1024
              ? {
                  review: {
                    head: review["head"],
                    branch: review["branch"],
                    refs: review["refs"],
                    ...(typeof review["exclusions"] === "string" &&
                    /^[a-f0-9]{64}$/u.test(review["exclusions"])
                      ? { exclusions: review["exclusions"] }
                      : {}),
                  },
                }
              : {}),
          };
        }),
    };
    this.repositoriesSignature = JSON.stringify([...restored.repositories].sort());
    return restored;
  }
  /** Commit live state before the next queued snapshot can observe it. */
  async save(snapshot: () => WorktreeStoredState, commit?: () => void): Promise<void> {
    const stateFile = this.stateFile;
    const save = this.pendingSave
      .catch(() => undefined)
      .then(async () => {
        const state = snapshot();
        const contents = JSON.stringify(state);
        const repositoriesSignature = JSON.stringify([...state.repositories].sort());
        const repositoriesChanged = this.repositoriesSignature !== repositoriesSignature;
        await mkdir(dirname(stateFile), { recursive: true });
        const temporary = `${stateFile}.${randomUUID()}.tmp`;
        try {
          await writeFile(temporary, contents, { flag: "wx", mode: 0o600 });
          await rename(temporary, stateFile);
        } finally {
          await rm(temporary, { force: true });
        }
        commit?.();
        this.repositoriesSignature = repositoriesSignature;
        if (repositoriesChanged) viewChanges.publish("repositories", "worktrees", "hosts");
        else viewChanges.publish("worktrees");
      });
    this.pendingSave = save;
    await save;
  }
}
