import type { DataViewApi } from "../../shared/data-views";
import { createTerminalView } from "../terminal/terminal-view-source";
import type { HostTerminalAction, SetupSource } from "./setup-source.d";

export function createSetupSource(
  createView = createTerminalView,
  closeSession?: (id: string) => Promise<void>,
  role: "preflight" | "settings" = "settings",
): SetupSource {
  const desktop = window.desktop;
  const ghSessions = new Map<string, boolean>();
  const hostActions = new Map<string, HostTerminalAction>();
  const installs = new Map<string, string>();
  const launches = new Set<Promise<unknown>>();
  const exited = new Set<string>();
  const earlyExits = new Set<string>();
  let offExit: (() => void) | undefined;
  const dispose = () => {
    offExit?.();
    offExit = undefined;
    earlyExits.clear();
  };
  const releaseObserver = () => {
    if (!installs.size && !launches.size) dispose();
  };
  const forgetInstall = (id: string) => {
    installs.delete(id);
    ghSessions.delete(id);
    hostActions.delete(id);
    exited.delete(id);
    releaseObserver();
  };
  let closing = false;
  let launchVersion = 0;
  const settled = async () => {
    while (launches.size) await Promise.allSettled([...launches]);
  };
  const trackInstall = <T>(
    start: () => Promise<T>,
    resolveSession: (state: T) => { id: string; host: string } | undefined,
  ): Promise<T> => {
    if (closing) return Promise.reject(new Error("Settings is closing"));
    launchVersion++;
    offExit ??= desktop.onExit((id) => {
      if (installs.has(id)) exited.add(id);
      else {
        earlyExits.add(id);
        if (earlyExits.size > 256) {
          const oldest = earlyExits.values().next().value;
          if (oldest !== undefined) earlyExits.delete(oldest);
        }
      }
    });
    const work = start().then((state) => {
      const session = resolveSession(state);
      if (session) {
        installs.set(session.id, session.host);
        if (earlyExits.delete(session.id)) exited.add(session.id);
      }
      return state;
    });
    launches.add(work);
    return work.finally(() => {
      launches.delete(work);
      releaseObserver();
    });
  };
  const views: DataViewApi = {
    subscribeView: (view, params, receive) => desktop.subscribeView(view, params, receive),
  };
  return {
    views,
    ...(role === "settings" && desktop.settingsWindow
      ? { suggestion: desktop.settingsWindow }
      : {}),
    editAgent: (id, enabled) => desktop.editAgent(id, enabled),
    editArguments: (id, expected, args) => desktop.editArguments(id, expected, args),
    editSound: (edit) => desktop.editSound(edit),
    hostTerminal: {
      stop: async (id) => {
        await (closeSession?.(id) ?? desktop.kill(id));
        forgetInstall(id);
      },
      createView: () => createView(),
      observe: (id, listener) => {
        let active = true;
        let generation = 0;
        let ended = false;
        const refresh = async () => {
          const current = ++generation;
          const snapshot = await desktop.workspace().catch(() => undefined);
          if (!active || ended || current !== generation) return;
          const row = snapshot?.terminals.find((row) => row.id === id);
          if (row)
            listener({
              exited: row.exited === true,
              ...(row.exitCode === undefined ? {} : { code: row.exitCode }),
            });
        };
        const off = desktop.onWorkspaceChange((_localOnly, change) => {
          if (!change || change.cause === "git") void refresh();
        });
        const offExit = desktop.onExit((exitedId, code) => {
          if (exitedId !== id || !active) return;
          ended = true;
          generation++;
          listener({ exited: true, code });
        });
        void refresh();
        return () => {
          active = false;
          off();
          offExit();
        };
      },
    },
    installs: {
      dispose,
      sessions: () =>
        new Map(
          [...installs]
            .filter(([id]) => hostActions.get(id)?.action !== "trust-origin")
            .map(([id, host]) => [host, id]),
        ),
      hostActions: () =>
        new Map(
          [...hostActions].filter(
            ([id, action]) => action.action !== "trust-origin" || !exited.has(id),
          ),
        ),
      hasSessions: () => installs.size > 0 || launches.size > 0,
      running: async () => {
        for (;;) {
          await settled();
          const version = launchVersion;
          const snapshot = await desktop.workspace();
          if (version !== launchVersion) continue;
          return snapshot.terminals.some(
            (row) => installs.has(row.id) && !row.exited && !exited.has(row.id),
          );
        }
      },
      close: async () => {
        closing = true;
        try {
          await settled();
          const snapshot = await desktop.workspace();
          for (const id of installs.keys()) {
            if (snapshot.terminals.some((row) => row.id === id))
              await (closeSession?.(id) ?? desktop.kill(id));
            forgetInstall(id);
          }
          releaseObserver();
        } finally {
          closing = false;
        }
      },
    },
    githubSignInSessions: () => new Map(ghSessions),
    githubSignIn: (id, action) => desktop.githubSignIn(id, action),
    repositoryRequirements: (action) => desktop.repositoryRequirements(action),
    copyHost: (command) => desktop.copyHost(command),
    hosts: (action) => {
      if (action.action !== "recipe" && action.action !== "trust-origin")
        return desktop.hosts(action);
      return trackInstall(
        () => desktop.hosts(action),
        ({ recipeSession }) => {
          if (!recipeSession) return undefined;
          hostActions.set(recipeSession, action);
          if (action.action === "recipe" && action.tool === "gh" && action.operation !== "install")
            ghSessions.set(recipeSession, action.operation === "install-sign-in");
          return { id: recipeSession, host: action.host };
        },
      );
    },
    localAgentInstall: (id) =>
      id === undefined && role === "settings"
        ? desktop.localAgentInstall()
        : trackInstall(
            () => desktop.localAgentInstall(id),
            ({ recipeSession, activeInstall }) => {
              if (id && recipeSession) return { id: recipeSession, host: `local:${id}` };
              if (activeInstall)
                return { id: activeInstall.session, host: `local:${activeInstall.agent}` };
            },
          ),
    checkReadiness: () => desktop.checkReadiness(),
    listTerminalFonts: (refresh) => desktop.listTerminalFonts(refresh),
    openThemesFolder: (kind) => desktop.openThemesFolder(kind),
    restartToUpdate: () => desktop.restartToUpdate(),
    dismissUpdateNotice: (notice) => desktop.dismissUpdateNotice(notice),
    state: () => desktop.setupState(),
    save: (patch, themeDigest) => desktop.saveSetup(patch, ...(themeDigest ? [themeDigest] : [])),
    changeAgentSetup: (id, action) => desktop.changeAgentSetup(id, action),
    changeAgyPlugin: (action) => desktop.changeAgyPlugin(action),
    scanAgents: (refresh, agent) =>
      agent === undefined ? desktop.scanAgents(refresh) : desktop.scanAgents(refresh, agent),
    repositories: async () => (await desktop.workspace()).repositories,
    subscribe: (listener) => desktop.onSetupChange(listener),
    suggestions: () => desktop.codeSuggestions(),
    scan: (id, folder, onProgress) => desktop.scanCode(id, folder, onProgress),
    apply: (selected) => desktop.applyRepositories(selected),
    ...(role === "settings"
      ? {
          editRepositories: (paths, registered) => desktop.editRepositories(paths, registered),
          gitLabTokens: {
            gitLabTokenState: (host) => desktop.gitLabTokenState(host),
            saveGitLabToken: (host, token) => desktop.saveGitLabToken(host, token),
            removeGitLabToken: (host) => desktop.removeGitLabToken(host),
          },
          environment: {
            views,
            environmentState: () => desktop.environmentState(),
            saveEnvironment: (change) => desktop.saveEnvironment(change),
            removeEnvironment: (scope, name, revision) =>
              desktop.removeEnvironment(
                scope,
                name,
                ...(revision === undefined ? [] : ([revision] as const)),
              ),
            readShellEnvironment: () => desktop.readShellEnvironment(),
            importEnvironment: (names) => desktop.importEnvironment(names),
          },
        }
      : {}),
    config: {
      views,
      status: () => desktop.configStatus(),
      decide: (decision, id) => desktop.decideConfig(decision, id),
      openFolder: () => desktop.openConfigFolder(),
      subscribe: (listener) => desktop.onConfigChange(listener),
    },
  };
}
