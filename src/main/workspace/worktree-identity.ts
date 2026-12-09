import { RemovalError } from "./worktree-outcome";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { checkoutGitDirectory } from "../../node-common/checkout-git-directory";
import { ApplicationError } from "../../shared/application-errors";
import type { IdentityDependencies } from "./worktree-state.d";

// Bind confirmation to both the filesystem entries and Git's per-worktree metadata.
// Birth time distinguishes recreated entries even when the filesystem reuses an inode.
export async function worktreeIdentity(path: string): Promise<string> {
  const gitDirectory = await checkoutGitDirectory(path);
  const entries = await Promise.all(
    [path, join(path, ".git"), gitDirectory].map(async (entry) => {
      const stat = await lstat(entry, { bigint: true });
      return [stat.dev, stat.ino, stat.birthtimeNs].map(String);
    }),
  );
  return JSON.stringify([gitDirectory, entries]);
}

export async function gitCommonDirectory(
  dependencies: IdentityDependencies,
  cwd: string,
): Promise<string> {
  return dependencies.realpath(
    (
      await dependencies.git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
    ).slice(0, -1),
  );
}

export async function checkoutIdentity(
  dependencies: IdentityDependencies,
  repositoryPath: string,
  path: string,
  allowMain: boolean,
  purpose?: "forge",
): Promise<string> {
  dependencies.validatePath(path);
  const trees = await dependencies.listWorktrees(repositoryPath);
  const tree = trees.find((item) => item.path === path);
  if (!allowMain && path === repositoryPath) throw new ApplicationError("worktree-main");
  if (!tree || tree.bare) throw new ApplicationError("worktree-missing");
  if (tree.locked) throw new ApplicationError("worktree-locked");
  if (tree.prunable) throw new ApplicationError("worktree-prunable");
  if ((await dependencies.realpath(path)) !== path)
    throw new RemovalError("identity_changed", "Worktree path has been redirected");
  const commonDirectory = (cwd: string) =>
    cwd === repositoryPath && dependencies.displayCommon
      ? dependencies.displayCommon()
      : gitCommonDirectory(dependencies, cwd);
  const common = await commonDirectory(repositoryPath);
  // A single Git invocation resolves both checkout paths at this forge check.
  // Git separates these answers by LF. Use the individual queries for paths containing LF.
  const directories =
    purpose === "forge"
      ? (
          await dependencies.git(path, [
            "rev-parse",
            "--path-format=absolute",
            "--absolute-git-dir",
            "--git-common-dir",
          ])
        )
          .slice(0, -1)
          .split("\n")
      : undefined;
  const pair = directories?.length === 2 ? directories : undefined;
  const gitDirectory = await dependencies.realpath(
    pair?.[0] ?? (await dependencies.git(path, ["rev-parse", "--absolute-git-dir"])).slice(0, -1),
  );
  if (
    (!allowMain && gitDirectory === common) ||
    (pair?.[1] !== undefined
      ? await dependencies.realpath(pair[1])
      : await commonDirectory(path)) !== common
  )
    throw new RemovalError(
      "identity_changed",
      "Worktree is not a linked checkout of this repository",
    );
  return worktreeIdentity(path);
}
