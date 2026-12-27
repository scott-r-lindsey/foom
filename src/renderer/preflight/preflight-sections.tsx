import { isTerminalCursorStyle } from "../../shared/terminal-cursor";
import { resolveInterfaceTheme } from "../../shared/interface-themes";
import { useState } from "react";
import { AgentsScopes } from "./agents-scopes";
import { HostsSettings } from "./hosts-settings";
import { ThemeMenu } from "./theme-menu";
import { ForgesSettings } from "./forges-settings";
import { TerminalFontPicker } from "./terminal-font-picker";
import { EnvironmentSettings } from "./environment-settings";
import { SoundControls } from "../sound/sound-controls";
import { useDarkAppearance } from "./use-dark-appearance";
import { ConfigControls } from "./config-controls";
import { TerminalThemePicker } from "./terminal-theme-picker";
import { AppearanceControls } from "./appearance-controls";
import { WelcomeStep } from "./welcome-step";
import { AgentsStep } from "./agents-step";
import { RepositoriesStep } from "./repositories-step";
import { WorktreeLocationControls } from "./worktrees-step";
import { ReadinessStep } from "./readiness-step";
import type { ComponentProps, RefObject } from "react";
import type { SetupState } from "../../shared/setup";
import type { SetupSource } from "./setup-source.d";
import type { useSetupSaves } from "./use-setup-saves";
import type { useRepositorySelection } from "./use-repository-selection";
import type { useReadiness } from "./use-readiness";

type SectionProps = Pick<
  ComponentProps<typeof AgentsStep>,
  "report" | "scanning" | "scan" | "changePlugin"
> &
  ReturnType<typeof useSetupSaves> &
  Pick<
    ReturnType<typeof useRepositorySelection>,
    "code" | "repositories" | "codeScanning" | "scanCode" | "selectRepositories"
  > & {
    source: SetupSource;
    state: SetupState;
    step: number;
    settingsMode: boolean;
    headingRef: RefObject<HTMLHeadingElement | null>;
    go: (next: number) => void;
    receiveState: (state: SetupState) => void;
    readiness: ReturnType<typeof useReadiness>;
    setError: (error: string) => void;
  };

function SoundSection({
  state,
  views,
  save,
}: Pick<SectionProps, "state" | "save"> & Pick<ComponentProps<typeof SoundControls>, "views">) {
  const { interfaceTheme, sound } = state.settings;
  const theme = resolveInterfaceTheme(interfaceTheme, useDarkAppearance(), state.themes);
  return (
    <SoundControls
      views={views}
      settings={sound}
      interfaceTheme={interfaceTheme}
      themeSounds={theme.sounds}
      onChange={save}
    />
  );
}

export function PreflightSections({
  source,
  state,
  step,
  settingsMode,
  headingRef,
  go,
  receiveState,
  readiness,
  setError,
  report,
  scanning,
  scan,
  changePlugin,
  save,
  saveArguments,
  savePermission,
  code,
  repositories,
  codeScanning,
  scanCode,
  selectRepositories,
}: SectionProps) {
  const [agentScope, setAgentScope] = useState("global");
  let content;
  if (step === 0) {
    content = <WelcomeStep headingRef={headingRef} go={go} />;
  } else if (step === 1) {
    content = (
      <>
        <AgentsPanel
          settingsMode={settingsMode}
          scope={agentScope}
          selectScope={setAgentScope}
          source={source}
          saveArguments={saveArguments}
          savePermission={savePermission}
          headingRef={headingRef}
          state={state}
          report={report}
          scanning={scanning}
          scan={scan}
          changePlugin={changePlugin}
          save={save}
        />
      </>
    );
  } else if (step === 2) {
    content = (
      <>
        <RepositoriesStep
          headingRef={headingRef}
          source={source}
          recentDays={state.settings.recentRepositoryDays}
          onRecentDays={(recentRepositoryDays) => {
            save({ recentRepositoryDays });
          }}
          immediate={settingsMode}
          code={code}
          repositories={repositories}
          codeScanning={codeScanning}
          scanCode={scanCode}
          setCode={selectRepositories}
        />
      </>
    );
  } else if (step === 5) {
    content = (
      <>
        <h2 ref={headingRef} tabIndex={-1}>
          Appearance
        </h2>
        <AppearanceControls
          settings={state.settings}
          catalog={state.themes}
          openFolder={() => source.openThemesFolder("theme")}
          onChange={save}
        />
      </>
    );
  } else if (step === 6) {
    content = (
      <>
        <h2 ref={headingRef} tabIndex={-1}>
          Terminal
        </h2>
        <div className="terminal-controls">
          <TerminalFontPicker source={source} value={state.settings.terminalFont} onChange={save} />
          <ThemeMenu
            label="Terminal font size"
            selected={String(state.settings.terminalFontSize)}
            choices={Array.from({ length: 23 }, (_, index) => ({
              id: String(index + 10),
              name: `${String(index + 10)} px`,
            }))}
            onChange={(size) => {
              save({ terminalFontSize: Number(size) });
            }}
          />
          <ThemeMenu
            label="Cursor style"
            selected={state.settings.terminalCursorStyle}
            choices={[
              { id: "block", name: "Block" },
              { id: "bar", name: "Bar" },
              { id: "underline", name: "Underline" },
            ]}
            onChange={(style) => {
              if (isTerminalCursorStyle(style)) save({ terminalCursorStyle: style });
            }}
          />
          <label className="check">
            <input
              type="checkbox"
              checked={state.settings.terminalCursorBlink}
              onChange={(event) => {
                save({ terminalCursorBlink: event.target.checked });
              }}
            />
            <span>Blink cursor</span>
          </label>
          {navigator.platform.startsWith("Mac") && (
            <label className="check">
              <input
                type="checkbox"
                checked={state.settings.middleClickPaste}
                onChange={(event) => {
                  save({ middleClickPaste: event.target.checked });
                }}
              />
              <span>Middle-click pastes selection</span>
            </label>
          )}
          {!navigator.platform.startsWith("Linux") && (
            <label className="check">
              <input
                type="checkbox"
                checked={state.settings.copyOnSelect}
                onChange={(event) => {
                  save({ copyOnSelect: event.target.checked });
                }}
              />
              <span>Copy on select</span>
            </label>
          )}
        </div>
        <label className="check">
          <input
            type="checkbox"
            aria-describedby="terminal-clipboard-disclosure"
            checked={state.settings.terminalClipboardWrites}
            onChange={(event) => {
              save({ terminalClipboardWrites: event.target.checked });
            }}
          />
          <span>Allow terminal clipboard writes (OSC 52)</span>
        </label>
        <p id="terminal-clipboard-disclosure" className="appearance-hint">
          Any program in a local or remote terminal can replace your clipboard without a click. You
          could then paste that content elsewhere. Clipboard reads are always refused.
        </p>
        <TerminalThemePicker
          settings={state.settings}
          catalog={state.themes}
          openFolder={() => source.openThemesFolder("terminal-theme")}
          onChange={save}
        />
      </>
    );
  } else if (step === 10 && settingsMode && source.environment) {
    content = (
      <EnvironmentSettings
        source={source.environment}
        headingRef={headingRef}
        onAgents={() => {
          go(1);
        }}
      />
    );
  } else if (step === 9 && source.config) {
    content = (
      <>
        <h2 ref={headingRef} tabIndex={-1}>
          Foom config
        </h2>
        <p className="preflight-intro">
          The Foom config folder contains plain files that Foom watches and validates. Edit them
          yourself, or launch an agent from the sidebar’s Foom config entry and ask it for changes.
          Invalid files are rejected and the last good version stays.
        </p>
        <ConfigControls config={source.config} />
      </>
    );
  } else if (step === 13 && settingsMode) {
    content = (
      <HostsSettings
        source={source}
        headingRef={headingRef}
        agents={state.settings.agents}
        defaultAgent={state.settings.defaultAgent}
        setupAgents={report?.agents}
        repositories={repositories}
        openLocalAgents={(scope) => {
          setAgentScope(scope);
          go(1);
        }}
        openAgents={(host) => {
          setAgentScope(`host:${host}`);
          go(1);
        }}
      />
    );
  } else if (step === 12) {
    content = (
      <ForgesSettings
        headingRef={headingRef}
        settings={state.settings}
        source={source}
        readiness={readiness}
        save={async (patch) => {
          receiveState(await source.save(patch));
        }}
      />
    );
  } else if (step === 11) {
    content = (
      <>
        <h2 ref={headingRef} tabIndex={-1}>
          General
        </h2>
        <WorktreeLocationControls state={state} repositories={repositories} save={save} />
        <label className="check">
          <input
            type="checkbox"
            checked={state.settings.checkForUpdates}
            onChange={(event) => {
              save({ checkForUpdates: event.target.checked });
            }}
          />
          <span>Check for updates</span>
        </label>
        {state.updates?.status === "error" && <p>Could not check for updates.</p>}
        {state.updates?.status === "available" && <p role="status">Update available</p>}
        {state.updates?.status === "downloaded" && (
          <button
            type="button"
            onClick={() => {
              void source.restartToUpdate?.().catch(() => {
                setError("Could not restart Foom.");
              });
            }}
          >
            Restart to update · {state.updates.runningAgents} running{" "}
            {state.updates.runningAgents === 1 ? "agent" : "agents"}
          </button>
        )}
        <label className="check">
          <input
            type="checkbox"
            checked={state.settings.showNestedRepositoryNames}
            onChange={(event) => {
              save({ showNestedRepositoryNames: event.target.checked });
            }}
          />
          <span>Show repository paths relative to code folder</span>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={state.settings.restoreSessions}
            onChange={(event) => {
              save({ restoreSessions: event.target.checked });
            }}
          />
          <span>Restore sessions on launch</span>
        </label>
        <label className="check">
          <input
            type="checkbox"
            disabled={!state.settings.localHostAvailable}
            checked={!!state.settings.localHostAvailable && !!state.settings.persistentShells}
            onChange={(event) => {
              if (state.settings.localHostAvailable)
                save({ persistentShells: event.target.checked });
            }}
          />
          <span>
            Use persistent local host for shells
            {!state.settings.localHostAvailable && " · Unavailable"}
          </span>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={state.settings.autoRemoveMergedWorktrees}
            onChange={(event) => {
              save({ autoRemoveMergedWorktrees: event.target.checked });
            }}
          />
          <span>Auto-remove merged worktrees</span>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={state.settings.showPullRequests ?? false}
            onChange={(event) => {
              save({ showPullRequests: event.target.checked });
            }}
          />
          <span>Show pull requests and checks</span>
        </label>
        <p>
          Foom uses your existing forge login to read pull request, merge request and check status.
          With native tracking, Foom sends repository, branch and pull or merge request identifiers
          directly to the assigned GitHub or GitLab API over HTTPS. Foom keeps the borrowed login
          token in memory during the session. Other forge reads use the selected CLI. Foom makes
          read-only requests and sends no terminal content.
        </p>
        <label className="concurrent-children">
          Show new children on the board
          <select
            value={state.settings.showNewChildren}
            onChange={(event) => {
              const showNewChildren = event.target.value;
              if (
                showNewChildren === "always" ||
                showNewChildren === "never" ||
                showNewChildren === "orchestrator"
              )
                save({ showNewChildren });
            }}
          >
            <option value="always">Always show</option>
            <option value="never">Never show</option>
            <option value="orchestrator">Let orchestrator choose</option>
          </select>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={state.settings.closeFinishedAgents}
            onChange={(event) => {
              save({ closeFinishedAgents: event.target.checked });
            }}
          />
          <span>Close finished agents</span>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={state.settings.wakeOrchestrator}
            onChange={(event) => {
              save({ wakeOrchestrator: event.target.checked });
            }}
          />
          <span>Wake idle orchestrators on child events</span>
        </label>
        <p>
          When unfocused, Foom checks hook idle and the live composer, sends Escape, checks again,
          then submits a fixed child-event notice. This is best-effort: a race may cancel a prompt
          or interrupt work, and a menu appearing after the final check remains a risk. If focus,
          authority or the wake setting changes during the final synchronous check and write, that
          one write may still go through; nothing later is written. No child output or report text
          is typed.
        </p>
        <label className="concurrent-children">
          Minimum minutes between wakes
          <input
            type="number"
            min={1}
            max={1440}
            value={state.settings.wakeIntervalMinutes}
            onChange={(event) => {
              if (event.target.value !== "" && event.target.validity.valid)
                save({ wakeIntervalMinutes: Number(event.target.value) });
            }}
          />
        </label>
        <label className="concurrent-children">
          Default agent
          <select
            value={state.settings.defaultAgent ?? ""}
            onChange={(event) => {
              save({ defaultAgent: event.target.value || null });
            }}
          >
            <option value="">None — require an agent</option>
            {[
              ...new Set([
                ...Object.keys(state.settings.agents),
                ...(report?.agents.map((agent) => agent.id) ?? []),
                ...(state.settings.defaultAgent ? [state.settings.defaultAgent] : []),
              ]),
            ]
              .sort()
              .map((id) => (
                <option key={id} value={id}>
                  {report?.agents.find((agent) => agent.id === id)?.name ?? id}
                </option>
              ))}
          </select>
        </label>
        <p>
          Used when launch, review or a review loop omits its agent. Unavailable providers refuse;
          Foom never chooses another.
        </p>
        <label className="concurrent-children">
          Concurrent children per orchestrator
          <input
            type="number"
            min={1}
            max={16}
            step={1}
            value={state.settings.concurrentChildren}
            onChange={(event) => {
              if (event.target.validity.valid && event.target.value !== "")
                save({ concurrentChildren: Number(event.target.value) });
            }}
          />
        </label>
        <label className="concurrent-children">
          Review rounds
          <input
            type="number"
            min={1}
            max={10}
            step={1}
            value={state.settings.reviewRounds}
            onChange={(event) => {
              if (event.target.validity.valid && event.target.value !== "")
                save({ reviewRounds: Number(event.target.value) });
            }}
          />
        </label>
        <label className="concurrent-children">
          Unread child reminder (minutes; 0 turns off)
          <input
            type="number"
            min={0}
            max={1440}
            step={1}
            value={state.settings.unreadChildMinutes}
            onChange={(event) => {
              if (event.target.validity.valid && event.target.value !== "")
                save({ unreadChildMinutes: Number(event.target.value) });
            }}
          />
        </label>
      </>
    );
  } else if (step === 8) {
    content = (
      <>
        <h2 ref={headingRef} tabIndex={-1}>
          Sound
        </h2>
        <SoundSection views={source.views} state={state} save={save} />
      </>
    );
  } else {
    content = (
      <ReadinessStep
        headingRef={headingRef}
        state={state}
        report={report}
        repositories={repositories}
        go={go}
        readiness={readiness}
      />
    );
  }

  return content;
}

function AgentsPanel({
  settingsMode,
  ...props
}: ComponentProps<typeof AgentsScopes> & { settingsMode: boolean }) {
  return settingsMode ? <AgentsScopes {...props} /> : <AgentsStep {...props} />;
}
