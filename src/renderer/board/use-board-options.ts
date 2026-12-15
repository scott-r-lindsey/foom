import { useBoardRead, useAgentsView, useSettingsView } from "../data/view-hooks";
import { useEffect, useMemo } from "react";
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
  const samples = worktrees?.views ? undefined : worktrees;
  const { query } = useBoardRead(
    samples,
    "launch-options",
    { inactive, overlayOpen },
    samples?.load?.bind(samples),
    useMemo(() => samples?.subscribe?.bind(samples), [samples]),
  );
  return worktrees?.views ? options : query.data;
}
