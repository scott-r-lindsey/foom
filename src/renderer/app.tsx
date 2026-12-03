import { ConfigThemeLauncherContext } from "./preflight/custom-theme-hint";
import type { SettingsSection } from "../shared/settings-window";
import type { BoardSource } from "./board/board-source.d";
import { attachTerminalSelectionBuffer } from "./terminal/middle-click";
import { restoreBoardFocus } from "./board/focus-restore";
import { LegalDialog } from "./about/legal-dialog";
import type { LegalDocument } from "../shared/app-menu";
import { AboutDialog } from "./about/about-dialog";
import { ActionError, ErrorPresentation } from "./board/error-presentation";
import { attachPreviewComposition } from "./board/preview-composition";
import type { ActiveThemeBitmaps } from "../shared/theme-bitmap";
import { attachInterfaceTheme } from "./ui/interface-theme";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { SetupState } from "../shared/setup";
import { Board } from "./board/board-view";
import { createSampleSource } from "./board/sample-board-source";
import { createAppSource } from "./board/live-board-source";
import { Preflight } from "./preflight/preflight-view";
import { SettingsStoppingDialog } from "./preflight/use-settings-exit";
import { createSetupSource } from "./preflight/setup-source";

function showConfirmationScrim(element: HTMLDivElement | null): void {
  element?.showPopover();
}

/**
 * Preflight runs until setup is complete; later changes live in Settings.
 * The board remains active while the independently owned Settings window is open.
 */
export function App() {
  const [source] = useState(() =>
    typeof FOOM_SAMPLE_BOARD !== "undefined" && FOOM_SAMPLE_BOARD
      ? createSampleSource()
      : createAppSource(),
  );
  return (
    <ErrorPresentation
      copyError={(error) =>
        source.sidebarCommand?.({ kind: "copy-error-text", error }) ??
        Promise.reject(new Error("Copy unavailable"))
      }
    >
      <AppContents source={source} />
    </ErrorPresentation>
  );
}
function AppContents({ source }: { source: BoardSource }) {
  const [legal, setLegal] = useState<{ id: LegalDocument; version: number }>();
  useEffect(
    () =>
      window.desktop.appMenu.onLegal((id) => {
        setLegal((current) => ({ id, version: (current?.version ?? 0) + 1 }));
      }),
    [],
  );
  const [about, setAbout] = useState(false);
  const [actionError, setActionError] = useState(false);
  useEffect(
    () =>
      source.subscribeCommands?.((command) => {
        if (command === "about") setAbout(true);
      }),
    [source],
  );
  useEffect(() => {
    const api = window.desktop.previews;
    if (api) return attachPreviewComposition(api);
  }, []);
  const [scrim, setScrim] = useState({ visible: false });
  const scrimOriginRef = useRef<{ target: Element | null } | undefined>(undefined);
  useLayoutEffect(() => {
    if (scrim.visible) return;
    const origin = scrimOriginRef.current;
    scrimOriginRef.current = undefined;
    // Remove the top-layer popover before restoring input: its native focus
    // cleanup can otherwise overwrite the fallback with body on Windows/macOS.
    if (!origin) return;
    restoreBoardFocus(origin.target);
  }, [scrim]);
  useEffect(() => {
    let showing = false;
    return source.confirmations?.onScrim?.((visible) => {
      if (visible === showing) return;
      if (visible && scrimOriginRef.current === undefined)
        scrimOriginRef.current = { target: document.activeElement };
      // A batched true/false pair must still commit its dismissal effect.
      setScrim({ visible });
      showing = visible;
    });
  }, [source]);
  const [setup] = useState(() =>
    createSetupSource(source.createHostView, source.closeHostSession, "preflight"),
  );
  useEffect(() => () => setup.installs?.dispose(), [setup]);
  const [art, setArt] = useState<ActiveThemeBitmaps>();
  useEffect(() => attachInterfaceTheme(setup, undefined, undefined, setArt), [setup]);
  useEffect(() => attachTerminalSelectionBuffer(setup), [setup]);
  const [state, setState] = useState<SetupState>();
  const [preflight, setPreflight] = useState(false);
  const settingsOpenerRef = useRef<Element | null>(null);
  useEffect(
    () =>
      window.desktop.settingsWindow?.onClose(() => {
        restoreBoardFocus(settingsOpenerRef.current);
        settingsOpenerRef.current = null;
      }),
    [],
  );
  const [board, setBoard] = useState(false);
  useEffect(() => {
    setup.state().then(
      (initial) => {
        setState(initial);
        if (initial.settings.setupComplete) setBoard(true);
        else setPreflight(true);
      },
      (error: unknown) => {
        // Settings are unreadable: the board still works with defaults.
        console.error("Unable to load setup:", error);
        setBoard(true);
      },
    );
  }, [setup]);
  return (
    <>
      {about && (
        <AboutDialog
          menu={window.desktop.appMenu}
          close={() => {
            setAbout(false);
          }}
        />
      )}
      {legal && (
        <LegalDialog
          key={legal.version}
          id={legal.id}
          menu={window.desktop.appMenu}
          close={() => {
            setLegal(undefined);
          }}
        />
      )}
      {actionError && (
        <ActionError
          message="Unable to open Settings."
          close={() => {
            setActionError(false);
          }}
        />
      )}
      {preflight && state && (
        <Preflight
          source={setup}
          initial={state}
          onLaunched={(next) => {
            setState(next);
            setPreflight(false);
            setBoard(true);
          }}
        />
      )}
      {board && (
        <Board
          art={art}
          source={source}
          soundSetup={setup}
          onConfigLaunchers={window.desktop.settingsWindow?.onConfigLaunchers}
          updateSource={setup}
          inactive={preflight}
          onSettings={(name) => {
            settingsOpenerRef.current = document.activeElement;
            void window.desktop.settingsWindow?.open(name).catch(() => {
              setActionError(true);
            });
          }}
        />
      )}
      <SettingsStoppingDialog />
      {scrim.visible && (
        <div
          className="board-confirmation-scrim"
          aria-hidden="true"
          popover="manual"
          ref={showConfirmationScrim}
        />
      )}
    </>
  );
}

export function SettingsApp() {
  const [setup] = useState(() => {
    const terminals = createAppSource();
    return createSetupSource(terminals.createHostView, terminals.closeHostSession);
  });
  const [state, setState] = useState<SetupState>();
  const [section, setSection] = useState<{ name: SettingsSection; sequence: number }>();
  const [scrim, setScrim] = useState(false);
  const [failure, setFailure] = useState<string>();
  useEffect(() => () => setup.installs?.dispose(), [setup]);
  useEffect(() => attachInterfaceTheme(setup), [setup]);
  useEffect(() => attachTerminalSelectionBuffer(setup), [setup]);
  useEffect(() => window.desktop.confirmations.onScrim?.(setScrim), []);
  useEffect(() => {
    const api = window.desktop.settingsWindow;
    if (!api) return;
    const off = api.onSection((name) => {
      setSection((current) => ({ name, sequence: (current?.sequence ?? 0) + 1 }));
    });
    void Promise.all([setup.state(), api.section()]).then(
      ([initial, route]) => {
        setState(initial);
        setSection((current) => current ?? { name: route, sequence: 0 });
      },
      () => {
        setFailure("Unable to open Settings.");
      },
    );
    return off;
  }, [setup]);
  return (
    <>
      {state && section && (
        <ConfigThemeLauncherContext
          value={() => {
            void window.desktop.settingsWindow?.openConfigLaunchers().catch(() => {
              setFailure("Unable to open the Foom config panel.");
            });
          }}
        >
          <Preflight
            source={setup}
            initial={state}
            settingsMode
            initialSection={section.name}
            sectionSequence={section.sequence}
            onEditsFlush={window.desktop.settingsWindow?.onEditsFlush}
            rememberSection={(name) => {
              void window.desktop.settingsWindow?.rememberSection(name).catch(() => undefined);
            }}
            onLaunched={setState}
            onClose={() => {
              void window.desktop.settingsWindow?.close().catch(() => {
                setFailure("Unable to close Settings.");
              });
            }}
          />
        </ConfigThemeLauncherContext>
      )}
      {failure && (
        <ActionError
          message={failure}
          close={() => {
            setFailure(undefined);
          }}
        />
      )}
      <SettingsStoppingDialog />
      {scrim && (
        <div
          className="board-confirmation-scrim"
          aria-hidden="true"
          popover="manual"
          ref={showConfirmationScrim}
        />
      )}
    </>
  );
}
