import { ConfigThemeLauncherContext } from "./preflight/custom-theme-hint";
import type { SettingsSection } from "../shared/settings-window";
import type { BoardSource } from "./board/board-source.d";
import { attachTerminalSelectionBuffer } from "./terminal/middle-click";
import { restoreBoardFocus } from "./focus-restore";
import { LegalDialog } from "./about/legal-dialog";
import type { LegalDocument } from "../shared/app-menu";
import { AboutDialog } from "./about/about-dialog";
import { ActionError, ErrorPresentation } from "./error-presentation";
import { attachPreviewComposition } from "./board/preview-composition";
import type { ActiveThemeBitmaps } from "../shared/theme-bitmap";
import { attachInterfaceTheme } from "./ui/interface-theme";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useView, useSettingsView } from "./data/view-hooks";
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

  const [route, setRoute] = useState<"preflight" | "board">();
  const { data: state, error } = useView(
    setup,
    "settings",
    () => setup.state(),
    undefined,
    {},
    route !== "board",
  );
  const settingsOpenerRef = useRef<Element | null>(null);
  useEffect(
    () =>
      window.desktop.settingsWindow?.onClose(() => {
        restoreBoardFocus(settingsOpenerRef.current);
        settingsOpenerRef.current = null;
      }),
    [],
  );
  // Choose once. A setup publication can precede the end of the launch animation.
  if (!route && (state || error))
    setRoute(state && !state.settings.setupComplete ? "preflight" : "board");
  useEffect(() => {
    if (error && !state) console.error("Unable to load setup:", error);
  }, [state, error]);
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
      {route === "preflight" && state && (
        <Preflight
          source={setup}
          initial={state}
          onLaunched={() => {
            setRoute("board");
          }}
        />
      )}
      {route === "board" && (
        <Board
          art={art}
          source={source}
          soundSetup={setup}
          onConfigLaunchers={window.desktop.settingsWindow?.onConfigLaunchers}
          updateSource={setup}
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
  const { data: state, error, setData } = useSettingsView(setup, () => setup.state());
  const [section, setSection] = useState<{ name: SettingsSection; sequence: number }>();
  const [scrim, setScrim] = useState(false);
  const [failure, setFailure] = useState<string>();
  useEffect(() => () => setup.installs?.dispose(), [setup]);
  useEffect(() => attachInterfaceTheme(setup), [setup]);
  useEffect(() => attachTerminalSelectionBuffer(setup), [setup]);
  useEffect(() => window.desktop.confirmations.onScrim?.(setScrim), []);
  const [dismissed, setDismissed] = useState(false);
  const message =
    failure ?? (error && !state && !dismissed ? "Unable to open Settings." : undefined);
  useEffect(() => {
    const api = window.desktop.settingsWindow;
    if (!api) return;
    const off = api.onSection((name) => {
      setSection((current) => ({ name, sequence: (current?.sequence ?? 0) + 1 }));
    });
    void api.section().then(
      (route) => {
        setSection((current) => current ?? { name: route, sequence: 0 });
      },
      () => {
        setFailure("Unable to open Settings.");
      },
    );
    return off;
  }, []);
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
            onLaunched={setData}
            onClose={() => {
              void window.desktop.settingsWindow?.close().catch(() => {
                setFailure("Unable to close Settings.");
              });
            }}
          />
        </ConfigThemeLauncherContext>
      )}
      {message && (
        <ActionError
          message={message}
          close={() => {
            setFailure(undefined);
            setDismissed(true);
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
