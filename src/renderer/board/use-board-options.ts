import { useAgentsView, useSettingsView } from "../data/view-hooks";
import { useEffect, useMemo, useState } from "react";
import { useBackgroundErrors } from "../error-presentation";
import type { BoardSource, LaunchOptions } from "./board-source.d";

export function useBoardOptions(
  source: BoardSource,
  inactive: boolean,
  overlayOpen: boolean,
): LaunchOptions | undefined {
  const worktrees = source.worktrees;
  const settings = useSettingsView(worktrees);
  const agents = useAgentsView(worktrees);
  const { report, clear } = useBackgroundErrors();
  useEffect(() => {
    if (settings.isError) report("launcher-settings", "Unable to load launcher settings.");
    else if (settings.isSuccess) clear("launcher-settings");
  }, [settings.isError, settings.isSuccess, report, clear]);
  useEffect(() => {
    if (agents.isError) report("launcher-agents", "Unable to load local agents.");
    else if (agents.isSuccess) clear("launcher-agents");
  }, [agents.isError, agents.isSuccess, report, clear]);
  // Registration and checkout membership already come from the sidebar.
  // Subscribing to every registration page here could exhaust the window cap.
  const preferences = settings.isError ? undefined : settings.data?.settings;
  const installations = agents.isError ? undefined : agents.data?.agents;
  const options = useMemo(() => {
    if (!preferences) return;
    return {
      agents: installations ?? [],
      enabled: preferences.agents,
      hooks: preferences.hooks,
      registeredHosts: preferences.registeredHosts ?? [],
      codeFolder: preferences.codeFolder,
      showNestedRepositoryNames: preferences.showNestedRepositoryNames,
    };
  }, [preferences, installations]);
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
