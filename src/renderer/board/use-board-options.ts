import { useAgentsView, useRepositoriesView, useSettingsView } from "../data/view-hooks";
import { useEffect, useMemo, useState } from "react";
import type { BoardSource, LaunchOptions } from "./board-source.d";

export function useBoardOptions(
  source: BoardSource,
  inactive: boolean,
  overlayOpen: boolean,
): LaunchOptions | undefined {
  const worktrees = source.worktrees;
  const settings = useSettingsView(worktrees);
  const agents = useAgentsView(worktrees);
  const repositories = useRepositoriesView(worktrees);
  const preferences = settings.data?.settings;
  const installations = agents.data?.agents;
  const registered = repositories.data;
  const options = useMemo(() => {
    if (!preferences || !installations || !registered) return;
    return {
      repositories: registered,
      agents: installations,
      enabled: preferences.agents,
      hooks: preferences.hooks,
      registeredHosts: preferences.registeredHosts ?? [],
      codeFolder: preferences.codeFolder,
      showNestedRepositoryNames: preferences.showNestedRepositoryNames,
    };
  }, [preferences, installations, registered]);
  useEffect(() => {
    if (options) worktrees?.primeLocal?.(options);
  }, [worktrees, options]);
  const sample = useSampleOptions(source, inactive, overlayOpen);
  return worktrees?.views ? options : sample;
}

function useSampleOptions(source: BoardSource, inactive: boolean, overlayOpen: boolean) {
  const [options, setOptions] = useState<LaunchOptions>();
  useEffect(() => {
    const samples = source.worktrees;
    if (!samples?.load || samples.views) return;
    const read = samples.load.bind(samples);
    let revision = 0;
    const load = () => {
      const request = ++revision;
      void read().then(
        (next) => {
          if (request === revision) setOptions(next);
        },
        () => {},
      );
    };
    const unsubscribe = samples.subscribe?.(load);
    load();
    return () => {
      revision++;
      unsubscribe?.();
    };
  }, [source, inactive, overlayOpen]);
  return options;
}
