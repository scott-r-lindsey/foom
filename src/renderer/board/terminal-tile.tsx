import { ThemeArt, ThemeArtContext } from "./theme-art";
import { agentPermissionLabels } from "../../shared/agent-permission-arguments";
import { DecisionPill } from "./message-board-decisions";
import { HostChip } from "./sidebar-machine-row";
import { reviewLabel } from "../../shared/review-state";
import { ActionError, captureErrorFocus, useBackgroundErrors } from "../error-presentation";
import { errorMessage } from "../../shared/application-errors";
import { OrchestrationMark } from "./orchestration-mark";
import type { PreviewSummary } from "../../shared/workspace";
import { TerminalMenu } from "../terminal-menu";
import type { TerminalContextMenu } from "../terminal/terminal-view-source.d";
import { SpaceMenu, TileMenu } from "./tile-menu";
import { AgentBadge } from "./agent-badge";
import {
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { CSSProperties, KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { BoardSource } from "./board-source.d";
import type { BoardRow } from "./board.d";
import type { SidebarPreferences } from "./sidebar.d";
import type { TileAction, TileMetrics, TileLayout, TileLeaf, TileRect } from "./tiles.d";
import { subscribeLights, lightState, movingLight } from "./light-activity";
import { light } from "./board";
import {
  sessionIdentity,
  sessionName,
  rowRepository,
  rowWorktree,
  agentBadges,
  previewOpener,
  sidebarParent,
} from "./sidebar-model";
import { tileRemovalControls, landingSpace } from "./tiles";

import type {
  TerminalViewSource,
  TerminalFocusRestoration,
} from "../terminal/terminal-view-source.d";

function isDisabledTitleControl(target: EventTarget): boolean {
  return (
    target instanceof Element &&
    target.closest('button:disabled, button[aria-disabled="true"]') !== null
  );
}

/** Shared title-bar state mark; illustration callers supply no live subscriptions. */
export function TileLight({
  row,
  lightRef,
}: {
  row: BoardRow;
  lightRef?: React.Ref<HTMLSpanElement>;
}) {
  return (
    <span
      ref={lightRef}
      data-light-state={lightState(row)}
      data-moving={movingLight(row)}
      data-exited={Boolean(row.exited)}
      className="board-light"
      style={{ "--light-opacity": light(row).opacity } as CSSProperties}
      role="img"
      aria-label={light(row).label}
    />
  );
}

function StartupSurface({ startup }: { startup: NonNullable<BoardRow["startup"]> }) {
  const [delay] = useState(() => Math.max(0, 200 - (Date.now() - startup.since)));
  return (
    <div
      className="tile-startup"
      data-remote={startup.remote}
      data-failed={Boolean(startup.error)}
      role="status"
      style={{ animationDelay: `${String(delay)}ms` }}
    >
      <span>{startup.error ?? startup.label}</span>
      {!startup.error && <span className="tile-startup-orbit" aria-hidden="true" />}
    </div>
  );
}

function TerminalView({
  view,
  session,
  active,
  launchVersion,
  row,
  name,
  startup,
  startupReady,
}: {
  startupReady: (() => void) | undefined;
  startup: BoardRow["startup"];
  row: BoardRow | undefined;
  name: string;
  view: TerminalViewSource;
  session: string | undefined;
  active: boolean;
  launchVersion: number;
}) {
  const status = useSyncExternalStore(view.subscribe, view.getSnapshot);
  const [opened, setOpened] = useState<string>();
  const mount = useCallback(
    (element: HTMLDivElement | null) => (element ? view.mount(element) : undefined),
    [view],
  );
  useEffect(() => {
    let current = true;
    if (active && session)
      void Promise.resolve(view.open(session)).then(() => {
        if (current) setOpened(session);
      });
    else void view.hide();
    return () => {
      current = false;
    };
    // A relaunch keeps its row ID but needs a fresh host attachment.
  }, [view, session, active, launchVersion]);
  useEffect(() => {
    if (startup?.pending === false && opened === session && status.firstFrame) startupReady?.();
  }, [startup, opened, session, status.firstFrame, startupReady]);
  return (
    <>
      <span className="tile-status visually-hidden" role="status">
        {status.status}
      </span>
      <div className="tile-terminal" ref={mount} />
      {status.pasteResult && (
        <div className="tile-paste-result" role="status">
          {status.pasteResult}
        </div>
      )}
      {row && startup?.pending === false && (opened !== session || !status.firstFrame) && (
        <StartupSurface
          startup={status.state === "failed" ? { ...startup, error: status.status } : startup}
        />
      )}
      {row && !startup && (row.dormant || status.attaching) && (
        <div
          className="tile-restoring"
          aria-label={row.unavailable ? `${name} · Unavailable` : `Restoring ${name}`}
          role="status"
        >
          <div className="tile-restoring-identity">
            <AgentBadge mark={row.kind === "shell" ? ">_" : agentBadges.get(row.agent)} />
            <span>{name}</span>
          </div>
          <div className="tile-restoring-lines" aria-hidden="true">
            <span />
            <span />
            <span />
          </div>
        </div>
      )}
    </>
  );
}
export const position = (rect: TileRect): CSSProperties => ({
  left: `${String(rect.x)}%`,
  top: `${String(rect.y)}%`,
  width: `${String(rect.width)}%`,
  height: `${String(rect.height)}%`,
});

export function Tile({
  tile,
  accessBar,
  emptyArtworkId,
  rect,
  number,
  source,
  row,
  decisionCount = 0,
  decisionsHidden = false,
  onDecisions,
  rows,
  preview,
  preferences,
  focused,
  maximized,
  behind,
  inactive,
  focusRequest,
  restoreFocusRequest,
  select,
  action,
  layout,
  measure,
  collapsing,
  arrived,
  acknowledgePreview,
  startupReady,
}: {
  accessBar: HTMLDivElement | null;
  layout: TileLayout;
  measure?: (() => TileMetrics | undefined) | undefined;
  collapsing: boolean;
  arrived: boolean;
  acknowledgePreview: () => void;
  rows: readonly BoardRow[];
  startupReady?: ((id: string) => void) | undefined;
  tile: TileLeaf;
  emptyArtworkId?: string | undefined;
  rect: TileRect;
  number: number;
  source: BoardSource;
  row: BoardRow | undefined;
  decisionCount?: number;
  decisionsHidden?: boolean;
  onDecisions?: ((row: BoardRow) => void) | undefined;
  preview: PreviewSummary | undefined;
  preferences: SidebarPreferences;
  focused: boolean;
  maximized: boolean;
  behind: boolean;
  inactive: boolean;
  focusRequest: number;
  restoreFocusRequest?: TerminalFocusRestoration | undefined;
  select: () => void;
  action: (action: TileAction) => void;
}) {
  const { report, clear } = useBackgroundErrors();
  const [view] = useState(() => source.createView?.());
  const [error, setError] = useState("");
  const errorOriginRef = useRef<Element | null>(null);
  const [menu, setMenu] = useState<{ anchor: HTMLElement; point?: { x: number; y: number } }>();
  const [terminalMenu, setTerminalMenu] = useState<TerminalContextMenu>();
  useEffect(() => view?.onContextMenu?.(setTerminalMenu), [view]);
  if (terminalMenu && (terminalMenu.id !== row?.id || inactive || behind)) {
    setTerminalMenu(undefined);
  }
  const menuRef = useRef<HTMLButtonElement>(null);
  const accessRef = useRef<HTMLButtonElement>(null);
  const lightRef = useRef<HTMLSpanElement>(null);
  const elementRef = useRef<HTMLElement>(null);
  const rowId = row?.id;
  const parent = row ? sidebarParent(row, rows) : undefined;
  const driver = rows.find((entry) => entry.id === row?.probeOwner);
  const occupied = Boolean(row || preview);
  const hasHeaderArt = Boolean(use(ThemeArtContext)?.slots["tile-header"]?.length);
  const removalControls = tileRemovalControls(row, Boolean(preview));
  const [hideControl, closeControl] = removalControls;
  const hideRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [headerTooSmall, setHeaderTooSmall] = useState(false);
  const terminal = Boolean(row && !preview);
  useLayoutEffect(() => {
    const element = elementRef.current;
    if (!terminal || !element || !accessBar || typeof ResizeObserver === "undefined") return;
    const measureHeader = () => {
      if (!element.getClientRects().length) return;
      const { width, height } = element.getBoundingClientRect();
      // The compact header uses two rows. Allow for tile borders, padding
      // and the part of an adjacent resize gutter inside the tile.
      setHeaderTooSmall(width < 48 || height < (width < 74 ? 62 : 36));
    };
    const observer = new ResizeObserver(measureHeader);
    observer.observe(element, { box: "border-box" });
    return () => {
      observer.disconnect();
    };
  }, [terminal, accessBar]);
  const access = terminal && headerTooSmall && accessBar && !inactive && !behind ? accessBar : null;
  const openTitleMenu = (point?: { x: number; y: number }) => {
    select();
    const anchor = accessRef.current ?? menuRef.current;
    if (anchor) setMenu(point ? { anchor, point } : { anchor });
  };
  const titleMenuKey = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    event.preventDefault();
    event.stopPropagation();
    if (!isDisabledTitleControl(event.target)) openTitleMenu();
  };
  // Keep keyboard focus on the available removal action through startup and exit.
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (hideControl.disabledReason && !closeControl.disabledReason && active === hideRef.current)
      closeRef.current?.focus();
    else if (
      closeControl.disabledReason &&
      !hideControl.disabledReason &&
      active === closeRef.current
    )
      hideRef.current?.focus();
  }, [hideControl.disabledReason, closeControl.disabledReason]);
  const exitStatus = row?.exited
    ? row.recipe
      ? row.exitCode === 0
        ? "Done"
        : "Failed"
      : "exited"
    : "";
  const exitDetail =
    exitStatus === "Failed" ? ` · exit code ${String(row?.exitCode ?? "unknown")}` : "";
  const exitDescription = exitStatus + exitDetail;
  const name = row ? sessionName(row, preferences) : (preview?.relativePath ?? "");
  useEffect(
    () =>
      rowId === undefined
        ? undefined
        : subscribeLights(
            source,
            (index) => {
              const current = index.get(rowId);
              return current && lightRef.current
                ? [{ row: current, element: lightRef.current }]
                : [];
            },
            undefined,
            rowId,
          ),
    [source, rowId],
  );
  const previewRef = useRef<HTMLDivElement>(null);
  const reportRef = useRef(() => {});
  // Hide the native view only when this preview leaves the tile. Re-running the
  // lifetime effect on every layout change detached and re-attached the view on
  // each step of a gutter drag, which some X11 compositors never repaint.
  useEffect(() => {
    const id = preview?.id;
    const element = previewRef.current;
    if (!id || !element || !source.previews) return;
    const report = () => {
      reportRef.current();
    };
    const observer = new ResizeObserver(report);
    observer.observe(element);
    window.addEventListener("resize", report);
    const tileElement = element.parentElement;
    tileElement?.addEventListener("transitionend", report);
    return () => {
      observer.disconnect();
      tileElement?.removeEventListener("transitionend", report);
      window.removeEventListener("resize", report);
      reportRef.current = () => {};
      void source.previews
        ?.bounds(id, { x: 0, y: 0, width: 0, height: 0, visible: false })
        .catch(() => {});
    };
  }, [source, preview?.id]);
  useEffect(() => {
    const id = preview?.id;
    const element = previewRef.current;
    if (!id || !element || !source.previews) return;
    reportRef.current = () => {
      const bounds = element.getBoundingClientRect();
      void source.previews
        ?.bounds(id, {
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height,
          visible: !inactive && !behind && bounds.width > 0 && bounds.height > 0,
        })
        .then(() => {
          clear(`preview-bounds:${id}`);
        })
        .catch(() => {
          report(`preview-bounds:${id}`, "Unable to display preview.", id);
        });
    };
    reportRef.current();
  }, [
    source,
    preview?.id,
    inactive,
    behind,
    rect.x,
    rect.y,
    rect.width,
    rect.height,
    clear,
    report,
  ]);
  const [navigationState, setNavigationState] = useState({ id: "", back: false, forward: false });
  const previewId = preview?.id;
  const navigation =
    navigationState.id === previewId ? navigationState : { back: false, forward: false };
  useEffect(() => {
    if (!previewId) return;
    let active = true;
    const receive = (state: { id: string; back: boolean; forward: boolean }) => {
      if (active && state.id === previewId) setNavigationState(state);
    };
    let updated = false;
    const off = source.previews?.onNavigation?.((state) => {
      if (state.id === previewId) {
        updated = true;
        receive(state);
      }
    });
    void source.previews
      ?.navigation?.(previewId)
      .then((state) => {
        if (!updated) receive(state);
      })
      .catch(() => {});
    return () => {
      active = false;
      off?.();
    };
  }, [source, previewId]);
  const travel = (direction: "back" | "forward") => {
    if (!preview) return;
    void source.previews?.travel?.(preview.id, direction).catch((error: unknown) => {
      setError(errorMessage(error, "Navigation failed"));
    });
  };
  const canReload = Boolean(preview && typeof source.previews?.reload === "function");
  const reload = () => {
    if (!preview) return;
    errorOriginRef.current = captureErrorFocus();
    void source.previews?.reload?.(preview.id).catch((error: unknown) => {
      setError(errorMessage(error, "Reload failed"));
    });
  };
  const lastFocusRef = useRef(0);
  const lastRestoreFocusRef = useRef<TerminalFocusRestoration>(undefined);
  useEffect(() => {
    const explicit = focusRequest !== lastFocusRef.current;
    if (!explicit && restoreFocusRequest === lastRestoreFocusRef.current) return;
    lastFocusRef.current = focusRequest;
    lastRestoreFocusRef.current = restoreFocusRequest;
    if (focused && !inactive && (!row?.startup || row.startup.pending === false)) {
      if (view && row?.kind !== "sample" && row && (!row.startup || row.startup.pending === false))
        view.focus(explicit ? undefined : restoreFocusRequest);
      else elementRef.current?.focus();
    }
  }, [focusRequest, restoreFocusRequest, focused, inactive, view, row]);
  return (
    <section
      ref={elementRef}
      className="terminal-tile"
      data-tile={tile.id}
      data-arrived={arrived}
      onPointerEnter={acknowledgePreview}
      data-preview-id={preview?.id}
      data-focused={occupied && focused}
      data-landing={!occupied && landingSpace(layout)?.id === tile.id}
      data-collapsing={collapsing}
      data-state={row ? lightState(row) : undefined}
      data-exited={row?.exited}
      data-kind={row?.kind ?? (preview ? "preview" : undefined)}
      data-empty={!occupied}
      data-maximized={maximized}
      data-behind={behind}
      style={position(maximized ? { x: 0, y: 0, width: 100, height: 100 } : rect)}
      aria-label={`Tile ${String(number)}${occupied ? `: ${name}` : ": empty"}${preview?.openedBy ? `, opened by ${previewOpener(preview, rows, preferences)}` : ""}`}
      aria-hidden={!occupied || undefined}
      tabIndex={occupied ? (focused ? 0 : -1) : undefined}
      inert={behind || inactive}
      onKeyDown={(event) => {
        if (!preview || event.ctrlKey || event.shiftKey) return;
        const back =
          (event.altKey && event.key === "ArrowLeft") || (event.metaKey && event.key === "[");
        const forward =
          (event.altKey && event.key === "ArrowRight") || (event.metaKey && event.key === "]");
        if (back || forward) {
          event.preventDefault();
          event.stopPropagation();
          travel(back ? "back" : "forward");
        }
      }}
      onContextMenu={(event) => {
        if (occupied) return;
        event.preventDefault();
        setMenu({ anchor: event.currentTarget, point: { x: event.clientX, y: event.clientY } });
      }}
      onFocus={() => {
        acknowledgePreview();
        if (occupied) select();
      }}
      onPointerDown={(event) => {
        if (!occupied) return;
        acknowledgePreview();
        select();
        if (
          event.button !== 2 &&
          event.target instanceof Element &&
          !event.target.closest("button") &&
          (event.button === 1 || !event.target.closest(".xterm"))
        ) {
          if (view && row && (!row.startup || row.startup.pending === false)) view.focus();
          else elementRef.current?.focus();
        }
      }}
    >
      {!occupied && <ThemeArt slot="empty" artworkId={emptyArtworkId} />}
      {occupied && (
        <header
          className="tile-title"
          data-header-art={hasHeaderArt || undefined}
          draggable={!row?.startup}
          onPointerDownCapture={(event) => {
            if (isDisabledTitleControl(event.target)) {
              event.preventDefault();
              event.stopPropagation();
            }
          }}
          onDoubleClick={(event) => {
            if (event.target instanceof Element && !event.target.closest("button"))
              action("maximize");
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            if (isDisabledTitleControl(event.target)) return;
            openTitleMenu({ x: event.clientX, y: event.clientY });
          }}
          onKeyDown={titleMenuKey}
        >
          <ThemeArt slot="tile-header" />
          <div className="tile-title-main">
            <div className="tile-heading">
              <div className="tile-heading-content">
                {row && (
                  <>
                    <span className="tile-light-backing">
                      <TileLight row={row} lightRef={lightRef} />
                    </span>
                    {exitStatus && (
                      <span className="tile-exit-status session-program" title={exitDescription}>
                        <span>{exitStatus}</span>
                        <span className="tile-exit-detail">{exitDetail}</span>
                        <svg role="img" aria-label={exitDescription} viewBox="0 0 16 16">
                          <path d="M7 2.5H3v11h4 M6 8h7 M10 5l3 3-3 3" />
                        </svg>
                      </span>
                    )}
                    <div className="tile-identity">
                      <h2 className="visually-hidden">{`${row.repository} › ${rowWorktree(row) === rowRepository(row) ? "Main checkout" : row.branch} › ${sessionName(row, preferences)}`}</h2>
                      {row.state === "waiting" && (
                        <span className="session-waiting">{light(row).label}</span>
                      )}
                      {row.review && (
                        <span
                          className="session-orchestration"
                          data-review-phase={row.review.phase}
                        >
                          {reviewLabel(row.review)}
                        </span>
                      )}
                      <AgentBadge mark={row.kind === "shell" ? ">_" : agentBadges.get(row.agent)} />
                      {row.orchestration?.role === "child" && (
                        <OrchestrationMark
                          kind={row.review && row.review.authorId !== row.id ? "review" : "rx"}
                          related={false}
                          label={
                            row.review && row.review.authorId !== row.id ? "Reviewer" : "Worker"
                          }
                          title={`Child of ${parent ? sessionName(parent, preferences) : row.orchestration.parentId}${row.orchestration.takenOver ? " · Taken over" : ""}`}
                        />
                      )}
                      {row.permissionLevel && (
                        <span className="session-bypass" title="Permission level requested by Foom">
                          {agentPermissionLabels[row.permissionLevel]}
                        </span>
                      )}
                      <span
                        className={row.probe ? "tile-location probe-driver" : "tile-location"}
                        title={`${row.repository} › ${row.branch}`}
                      >
                        {row.probe
                          ? `Probe · ${driver ? sessionName(driver, preferences) : "Config session"}`
                          : `${row.repository} › ${row.branch}`}
                      </span>
                      {row.placement?.kind === "remote" &&
                        source
                          .getMachines?.()
                          .filter(
                            (machine) =>
                              machine.host ===
                              (row.placement?.kind === "remote" ? row.placement.host : undefined),
                          )
                          .map((machine) => <HostChip key={machine.host} machine={machine} icon />)}
                      <span
                        className="tile-name"
                        title={sessionIdentity(row, source.shellName?.())}
                      >
                        {sessionName(row.probe ? { ...row, probe: false } : row, preferences)}
                      </span>
                      {!row.exited && row.foregroundProgram && (
                        <span className="session-program">{row.foregroundProgram}</span>
                      )}
                    </div>
                  </>
                )}
                {preview && (
                  <>
                    <svg className="preview-glyph" aria-hidden="true" viewBox="0 0 16 16">
                      <path d="M4 1.5h5l3 3v10H4z M9 1.5v3h3 M6 8h4 M6 10.5h4" />
                    </svg>
                    <div className="tile-identity">
                      {arrived && (
                        <span className="visually-hidden" role="status">
                          New preview
                        </span>
                      )}
                      <AgentBadge
                        mark={
                          preview.kind === "markdown"
                            ? "MD"
                            : preview.kind === "image"
                              ? "IMG"
                              : "HTML"
                        }
                      />
                      <span className="tile-name" title={preview.relativePath}>
                        {preview.relativePath}
                      </span>
                      {preview.openedBy && (
                        <span
                          className="preview-opener"
                          title={`Opened by ${previewOpener(preview, rows, preferences)}`}
                        >
                          <span>opened by</span>
                          <AgentBadge mark={agentBadges.get(preview.openedBy.agent) ?? "?"} />
                        </span>
                      )}
                    </div>
                    {preview.network && (
                      <span
                        className="preview-network"
                        role="img"
                        aria-label="Network enabled"
                        title="Network enabled"
                      >
                        <svg aria-hidden="true" viewBox="0 0 16 16">
                          <circle cx="8" cy="8" r="6" />
                          <ellipse cx="8" cy="8" rx="2.5" ry="6" />
                          <path d="M2 8h12" />
                        </svg>
                        <span>network</span>
                      </span>
                    )}
                  </>
                )}
              </div>
            </div>
            <button
              ref={menuRef}
              type="button"
              className="tile-number"
              disabled={Boolean(row?.startup)}
              inert={Boolean(access && !row?.startup)}
              aria-label={`Tile ${String(number)} menu`}
              aria-haspopup="dialog"
              aria-expanded={Boolean(menu)}
              onClick={(event) => {
                setMenu(menu ? undefined : { anchor: event.currentTarget });
              }}
            >
              {number} <span aria-hidden="true">⌄</span>
            </button>
          </div>
          <div className="tile-controls">
            {preview && (navigation.back || navigation.forward) && (
              <>
                <button
                  type="button"
                  aria-label="Back"
                  title="Back (Alt+Left)"
                  disabled={!navigation.back}
                  onClick={() => {
                    travel("back");
                  }}
                >
                  ←
                </button>
                <button
                  type="button"
                  aria-label="Forward"
                  title="Forward (Alt+Right)"
                  disabled={!navigation.forward}
                  onClick={() => {
                    travel("forward");
                  }}
                >
                  →
                </button>
              </>
            )}
            {canReload && (
              <button type="button" className="preview-reload" aria-label="Reload" onClick={reload}>
                <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14">
                  <path
                    d="M12.5 5.5A5 5 0 1 0 13 9 M12.5 2v3.5H9"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            )}
            <button
              type="button"
              aria-label={maximized ? "Restore tile" : "Maximize tile"}
              title={maximized ? "Restore tile" : "Maximize tile"}
              onClick={() => {
                action("maximize");
              }}
            >
              □
            </button>
            {removalControls.map((control) => (
              <button
                key={control.action}
                ref={control.action === "hide" ? hideRef : closeRef}
                type="button"
                aria-label={control.label}
                aria-disabled={Boolean(control.disabledReason) || undefined}
                inert={Boolean(access && row?.startup && control.action === "close")}
                tabIndex={control.disabledReason ? -1 : undefined}
                title={control.disabledReason ?? control.label}
                onClick={() => {
                  if (!control.disabledReason) action(control.action);
                }}
              >
                {control.glyph}
              </button>
            ))}
          </div>
        </header>
      )}
      {access &&
        createPortal(
          row?.startup ? (
            <button
              type="button"
              onClick={() => {
                action("close");
              }}
            >
              Cancel tile {number} startup
            </button>
          ) : (
            <button
              type="button"
              ref={accessRef}
              aria-haspopup="dialog"
              aria-expanded={Boolean(menu)}
              onClick={() => {
                if (menu) setMenu(undefined);
                else openTitleMenu();
              }}
              onKeyDown={titleMenuKey}
            >
              Tile {number} menu
            </button>
          ),
          access,
        )}
      {!occupied && menu?.point && !inactive && !behind && (
        <SpaceMenu
          anchor={menu.anchor}
          point={menu.point}
          layout={{ ...layout, focused: tile.id }}
          metrics={measure?.()}
          close={() => {
            setMenu(undefined);
          }}
          action={action}
        />
      )}
      {row && terminalMenu && !inactive && !behind && (
        <TerminalMenu
          menu={terminalMenu}
          layout={{ ...layout, focused: tile.id }}
          metrics={measure?.()}
          close={() => {
            setTerminalMenu(undefined);
          }}
          action={action}
        />
      )}
      {occupied && menu && !inactive && !behind && !row?.startup && (
        <TileMenu
          copyPath={
            preview
              ? () =>
                  source.previews?.copyPath?.(preview.id) ??
                  Promise.reject(new Error("Copy unavailable"))
              : undefined
          }
          anchor={menu.anchor}
          point={menu.point}
          layout={{ ...layout, focused: tile.id }}
          metrics={measure?.()}
          row={row}
          preview={preview}
          reload={canReload ? reload : undefined}
          name={name}
          number={number}
          view={view}
          moves={source.windows?.moves}
          content={
            tile.content
              ? {
                  kind: tile.content.kind,
                  id:
                    tile.content.kind === "terminal" ? tile.content.session : tile.content.preview,
                }
              : undefined
          }
          moveError={() => {
            setError("Unable to move tile to window.");
          }}
          popout={preview ? typeof source.previews?.popout === "function" : Boolean(source.windows)}
          network={
            preview && preview.worktree !== "foom:manual" && source.previews?.network
              ? () => {
                  errorOriginRef.current = captureErrorFocus();
                  void source.previews
                    ?.network?.(preview.id, !preview.network)
                    .catch((error: unknown) => {
                      setError(errorMessage(error, "Network change failed"));
                    });
                }
              : undefined
          }
          close={() => {
            setMenu(undefined);
          }}
          action={action}
        />
      )}
      {row && (
        <>
          {row.probeNote && (
            <p className="probe-note" role="note">
              Runs the real CLI on your account. May use credits.
            </p>
          )}
          {!row.probe && row.state === "needs_input" && (
            <div className="tile-attention">
              <span title={row.reason}>{row.reason}</span>
              <button
                type="button"
                aria-label="Dismiss incorrect attention flag"
                title="Dismiss incorrect attention flag (records a false positive)"
                onClick={() => {
                  errorOriginRef.current = captureErrorFocus();
                  setError("");
                  void Promise.resolve(source.resolve(row.id, "Dismissed")).catch(() => {
                    setError("Unable to record feedback. Try again.");
                  });
                }}
              >
                Dismiss
              </button>
            </div>
          )}
          {row.kind === "sample" && (
            <div className="sample-terminal">
              <pre>{row.tail.join("\n")}</pre>
              <p>Sample output · read-only</p>
            </div>
          )}
        </>
      )}
      {row && decisionCount > 0 && onDecisions && (
        <DecisionPill
          count={decisionCount}
          hidden={decisionsHidden}
          onOpen={() => {
            onDecisions(row);
          }}
        />
      )}
      {preview && <div className="tile-shell" ref={previewRef} />}
      {error && (
        <ActionError
          message={error}
          returnFocus={() => errorOriginRef.current}
          close={() => {
            setError("");
          }}
        />
      )}
      {row?.startup && row.startup.pending !== false && <StartupSurface startup={row.startup} />}
      {view && (
        <div
          className="tile-shell"
          hidden={
            !row || row.kind === "sample" || Boolean(row.startup && row.startup.pending !== false)
          }
        >
          <TerminalView
            view={view}
            startup={row?.startup}
            startupReady={
              row && startupReady
                ? () => {
                    startupReady(row.id);
                  }
                : undefined
            }
            row={row}
            name={name}
            session={
              row?.kind === "sample" || (row?.startup && row.startup.pending !== false)
                ? undefined
                : row?.id
            }
            active={!inactive && (!row?.startup || row.startup.pending === false)}
            launchVersion={row?.launchVersion ?? 0}
          />
        </div>
      )}
    </section>
  );
}
