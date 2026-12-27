import { DEFAULT_SOUND } from "../../src/shared/sounds";
import type { AgentInstallation } from "../../src/shared/agents";
import type { Settings, SetupState } from "../../src/shared/setup";
import type { AgentReport } from "../../src/shared/workspace";

export function setupState(
  settings: Partial<Settings> = {},
  rest: Partial<Omit<SetupState, "settings">> = {},
): SetupState {
  return {
    settings: {
      agyPluginOfferAnswered: false,
      setupComplete: false,
      checkForUpdates: true,
      hooks: true,
      restoreSessions: true,
      showNewChildren: "always",
      closeFinishedAgents: true,
      wakeOrchestrator: false,
      wakeIntervalMinutes: 3,
      showNestedRepositoryNames: false,
      middleClickPaste: false,
      copyOnSelect: false,
      terminalClipboardWrites: false,
      concurrentChildren: 4,
      reviewRounds: 5,
      defaultAgent: null,
      recentRepositoryDays: 30,
      unreadChildMinutes: 5,
      autoRemoveMergedWorktrees: false,
      forges: { github: true },
      githubTransports: {},
      gitlabTransports: {},
      forgeHosts: { "github.com": "github" },
      agents: { claude: true, codex: true, agy: true },
      agentArguments: { claude: [], codex: [], agy: [] },
      agentBypassAcknowledged: { claude: false, codex: false, agy: false },
      worktreeLocation: "root",
      panelColor: "vivid",
      interfaceTheme: "follow",
      interfaceScale: 100,
      terminalFontSize: 14,
      terminalFont: "Hack Nerd Font Mono",
      terminalTheme: "follow",
      terminalCursorStyle: "block",
      terminalCursorBlink: true,
      sound: DEFAULT_SOUND,
      codeFolder: null,
      ...settings,
    },
    worktreeRoot: "/home/me/.foom/worktrees",
    ...rest,
  };
}

/** What each agent's `--version` really prints, worded differently by each. */
const VERSIONS = {
  claude: "2.1.300 (Claude Code)",
  codex: "codex-cli 0.155.1",
  agy: "1.2.13",
} as const;

export function installation(
  id: "claude" | "codex" | "agy",
  found = true,
  hooks = id !== "agy",
): AgentInstallation {
  return {
    id,
    notifierReplacement: id === "codex",
    path: found ? `/bin/${id}` : null,
    version: found ? VERSIONS[id] : null,
    hooks: found && hooks,
    reason: found
      ? hooks
        ? "Hooks supported"
        : "Unverified hook support; using output evaluation."
      : "Not found on PATH",
  };
}

export function report(...agents: AgentInstallation[]): AgentReport {
  return { warning: null, agents };
}
