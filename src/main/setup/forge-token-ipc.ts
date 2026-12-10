import type { ForgeRuntime } from "../control/forge-runtime";
import type { WindowIpc } from "../window/window-ipc";

/** Registered exclusively for the trusted Settings document. */
export function attachGitLabTokens(
  ipc: WindowIpc,
  forge: Pick<ForgeRuntime, "gitLabTokenState" | "saveGitLabToken" | "removeGitLabToken">,
  accepts: (channel: string) => boolean,
  trackWrite: <T>(work: () => Promise<T>) => Promise<T>,
): () => void {
  const state = "gitlab-token:state";
  const save = "gitlab-token:save";
  const remove = "gitlab-token:remove";
  const permission = (channel: string, count: number, args: unknown[]) => {
    if (!accepts(channel) || args.length !== count)
      throw new Error("GitLab token action unavailable");
    return () => accepts(channel);
  };
  ipc.handle(state, (_event, ...args) => {
    permission(state, 1, args);
    return forge.gitLabTokenState(args[0]);
  });
  ipc.handle(save, (_event, ...args) => {
    const allowed = permission(save, 2, args);
    return trackWrite(() => forge.saveGitLabToken(args[0], args[1], allowed));
  });
  ipc.handle(remove, (_event, ...args) => {
    const allowed = permission(remove, 1, args);
    return trackWrite(() => forge.removeGitLabToken(args[0], allowed));
  });
  return () => {
    for (const channel of [state, save, remove]) ipc.removeHandler(channel);
  };
}
