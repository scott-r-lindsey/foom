import type { ActiveThemeBitmaps } from "../../shared/theme-bitmap";
import { ThemeArtContext } from "./theme-art";
import { ConfigThemeLauncherContext } from "../preflight/custom-theme-hint";
import type { TerminalFocusRestoration } from "../terminal/terminal-view-source.d";
import { restoreBoardFocus, captureTerminalFocusRestoration } from "./focus-restore";
import type { ComponentProps, ReactNode, SetStateAction } from "react";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { applicationErrorCode, errorMessage } from "../../shared/application-errors";
import type { WindowAudioState } from "../../shared/windows";
import type { PreviewSummary, SidebarCommand } from "../../shared/workspace";
import type { SetupSource } from "../preflight/setup-source.d";
import { createSoundController } from "../sound/sound-controller";
import { createAudioSink } from "../sound/web-audio";
import { MessageBoardPanel } from "./message-board-view";
import { decisionLabel, DecisionsDialog, useDecisionCounts } from "./message-board-decisions";
import type { DecisionDraft, DecisionSession } from "./message-board-decisions";
import { ActionLog } from "./action-log-view";
import type { BoardSource } from "./board-source.d";
import type { BoardRow } from "./board.d";
import {
  ActionError,
  captureErrorFocus,
  ErrorPresentation,
  useBackgroundErrors,
} from "./error-presentation";
import { SidebarControls } from "./sidebar-controls";
import {
  repositoryKey,
  rowRepository,
  rowWorktree,
  worktreeKey,
  sidebarRepositories,
} from "./sidebar-model";
import {
  createPreferencesStore,
  renameSession,
  pruneExpansion,
  mergeExpansion,
} from "./sidebar-preferences";
import { Sidebar } from "./sidebar-view";
import { TileArea } from "./tile-area";
import { UpdateNotices } from "./update-notices";
import {
  contentId,
  leaves,
  placeContent,
  placeSession,
  sessionId,
  terminals,
  TILE_STORAGE,
} from "./tiles";
import type { TileAction, TileDrag } from "./tiles.d";
import { useBoardCommands } from "./use-board-commands";
import { useBoardOptions } from "./use-board-options";
import { useBoardTiles } from "./use-board-tiles";

import { useBoardActivity } from "./use-board-activity";
const commandFailures: Readonly<Record<SidebarCommand["kind"], string>> = {
  "open-handoff-link": "Unable to open link.",
  "home-shell": "Unable to start shell.",
  "repository-launch": "Unable to start session.",
  "machine-launch": "Unable to start session.",
  "copy-home-path": "Unable to copy home path.",
  "config-launch": "Unable to launch Foom config.",
  "copy-config-path": "Unable to copy config path.",
  "open-pull-request": "Unable to open pull request.",
  "copy-worktree-path": "Unable to copy worktree path.",
  launch: "Unable to launch session.",
  "remove-worktree": "Unable to remove worktree.",
  "cleanup-worktree": "Unable to clean up worktree.",
  "prune-worktree": "Unable to prune worktree.",
  "delete-merged-worktrees": "Unable to delete merged worktrees.",
  "review-kept-worktrees": "Unable to review kept worktrees.",
  "remove-repository": "Unable to remove repository.",
  stop: "Unable to stop session.",
  close: "Unable to close session.",
  forget: "Unable to run this command.",
  restart: "Unable to restart shell.",
  resume: "Unable to resume conversation.",
  "resume-id": "Unable to resume conversation.",
  "new-conversation": "Unable to start conversation.",
  "copy-default-branch": "Unable to copy",
  "copy-worktree-branch": "Unable to copy",
  "copy-worktree-head": "Unable to copy",
  "copy-pull-request-number": "Unable to copy",
  "copy-pull-request-url": "Unable to copy",
  "copy-remote-url": "Unable to copy",
  "copy-foom-session-id": "Unable to copy",
  "copy-parent-id": "Unable to copy",
  "copy-child-id": "Unable to copy",
  "copy-handoff-summary": "Unable to copy",
  "copy-error-text": "Unable to copy",
  "copy-session-id": "Unable to copy session ID.",
  "make-orchestrator": "Unable to make orchestrator.",
  "revoke-orchestrator": "Unable to revoke orchestrator.",
  "elevate-dispatcher": "Unable to elevate to dispatcher.",
  "demote-dispatcher": "Unable to demote dispatcher.",
  "take-over": "Unable to take over session.",
};
const emptyPreviews: readonly PreviewSummary[] = [];
export function Board({
  art,
  ...props
}: ComponentProps<typeof BoardContents> & { art?: ActiveThemeBitmaps | undefined }) {
  return (
    <ErrorPresentation
      copyError={(error) =>
        props.source.sidebarCommand?.({ kind: "copy-error-text", error }) ??
        Promise.reject(new Error("Copy unavailable"))
      }
    >
      <ThemeArtContext value={art}>
        <BoardContents {...props} />
      </ThemeArtContext>
    </ErrorPresentation>
  );
}
function BoardContents({
  source,
  inactive = false,
  onSettings,
  settingsView,
  onCloseSettings,
  soundSetup,
  updateSource,
}: {
  source: BoardSource;
  soundSetup?: Pick<SetupSource, "state" | "subscribe"> & Partial<Pick<SetupSource, "save">>;
  /** Preflight is covering the board; it stays mounted so terminals keep running. */
  inactive?: boolean;
  onSettings?: (section?: "config" | "hosts") => void;
  settingsView?: ReactNode;
  updateSource?: ComponentProps<typeof UpdateNotices>["source"];
  onCloseSettings?: (proceed?: () => void) => void;
}) {
  const [approvalCount, setApprovalCount] = useState(0);
  useEffect(() => source.confirmations?.onApprovals?.(setApprovalCount), [source]);
  const configPanelRef = useRef<(() => void) | undefined>(undefined);
  const storageKey = source.windows ? `${TILE_STORAGE}.${source.windows.id}` : TILE_STORAGE;
  const [drag, setDrag] = useState<TileDrag>();
  const [incomingDrag, setIncomingDrag] = useState<string | null>(null);
  const dragGestureRef = useRef<object | undefined>(undefined);
  const dragTokenRef = useRef<string | undefined>(undefined);
  const endDrag = () => {
    dragGestureRef.current = undefined;
    const token = dragTokenRef.current;
    dragTokenRef.current = undefined;
    if (token) void source.windows?.moves?.endDrag(token).catch(() => {});
    setDrag(undefined);
  };
  useEffect(() => source.windows?.moves?.onDrag(setIncomingDrag), [source]);
  useEffect(
    () => () => {
      dragGestureRef.current = undefined;
      const token = dragTokenRef.current;
      if (token) void source.windows?.moves?.endDrag(token).catch(() => {});
    },
    [source],
  );
  const { report: reportBackground, clear: clearBackground } = useBackgroundErrors();
  const [prune, setPrune] =
    useState<Extract<SidebarCommand, { kind: "remove-worktree" | "prune-worktree" }>>();
  const actionOriginRef = useRef<Element | null>(null);
  const [actionMessage, setActionMessage] = useState("");
  const setRemoveError = useCallback((message: SetStateAction<string>) => {
    setPrune(undefined);
    setActionMessage(message);
  }, []);
  const [logOpen, setLogOpen] = useState(false);
  const [boardOpen, setBoardOpen] = useState(false);
  const [decisionSession, setDecisionSession] = useState<DecisionSession>();
  const decisionOriginRef = useRef<HTMLElement | null>(null);
  const decisionDraftsRef = useRef(new Map<string, DecisionDraft>());
  const decisionRequestRef = useRef(0);
  const { counts, orchestrators } = useDecisionCounts(
    source.messageBoard?.decisions,
    source.subscribe,
  );
  const decisionTotal = Object.values(counts).reduce((total, count) => total + count, 0);
  const countFor = (session: string) => counts[orchestrators?.[session] ?? ""] ?? 0;
  const openDecisions = (repository: string, name: string) => {
    const id = ++decisionRequestRef.current;
    const origin = document.activeElement;
    void source.messageBoard
      ?.decisions?.({ repository, watch: [] })
      .then(({ questions }) => {
        if (id !== decisionRequestRef.current || !questions.length) return;
        decisionOriginRef.current = origin instanceof HTMLElement ? origin : null;
        const draft = decisionDraftsRef.current.get(repository);
        setDecisionSession({ repository, name, questions, ...(draft ? { draft } : {}) });
      })
      .catch(() => {
        reportBackground("board-decisions", "Unable to load decisions.");
      });
  };
  const closeDecisions = (draft?: DecisionDraft) => {
    if (decisionSession) {
      if (draft) decisionDraftsRef.current.set(decisionSession.repository, draft);
      else decisionDraftsRef.current.delete(decisionSession.repository);
    }
    setDecisionSession(undefined);
    const origin = decisionOriginRef.current;
    requestAnimationFrame(() => {
      if (origin?.isConnected && !origin.hidden) origin.focus();
      if (document.activeElement !== origin)
        document.querySelector<HTMLElement>(".message-board-toggle")?.focus();
    });
  };
  const boardShown = boardOpen && !logOpen && !settingsView;
  const settingsOpen = Boolean(settingsView) || logOpen || boardShown;
  const paneInactive = inactive || settingsOpen;
  const liveRows = useSyncExternalStore(source.subscribe, source.getSnapshot);
  const [startingRows, setStartingRows] = useState<BoardRow[]>([]);
  const pendingLaunchesRef = useRef(new Map<string, string>());
  const startupOperationsRef = useRef(
    new Map<string, { operation: string; terminalId?: string }>(),
  );
  const rows = useMemo(() => {
    const pending = new Set(startingRows.map((row) => row.id));
    return startingRows.length
      ? [
          ...liveRows.filter((row) => !pending.has(row.id)),
          ...startingRows.map((row) =>
            row.startup?.pending === false
              ? { ...(liveRows.find((entry) => entry.id === row.id) ?? row), startup: row.startup }
              : row,
          ),
        ]
      : liveRows;
  }, [liveRows, startingRows]);
  const previews = source.previews?.getSnapshot() ?? emptyPreviews;
  const [arrivals, setArrivals] = useState<ReadonlySet<string>>(() => new Set());
  const acknowledgePreview = (id: string) => {
    setArrivals((current) => {
      const next = new Set(current);
      next.delete(id);
      return next;
    });
  };
  useEffect(
    () => source.connect?.({ report: reportBackground, clear: clearBackground }),
    [source, reportBackground, clearBackground],
  );
  const toggleSidebarRef = useRef<(() => void) | undefined>(undefined);
  const [sidebarCompact, setSidebarCompact] = useState(false);
  const {
    otherViews,
    splitRefusal,
    layout,
    boardRef,
    layoutRef,
    focusRequest,
    setFocusRequest,
    changeLayout,
    placementOptions,
    completeStartup,
    failStartup,
    tileAction: regularTileAction,
  } = useBoardTiles({
    source,
    soundSetup,
    rows,
    previews,
    storageKey,
    setArrivals,
    setRemoveError,
  });
  const openDecisionPreview = source.messageBoard?.openPreview;
  const tileAction = (tile: string, action: Exclude<TileAction, "popout" | "new-shell">) => {
    const session = sessionId(leaves(layoutRef.current.tree).find((leaf) => leaf.id === tile));
    const startup = session ? startupOperationsRef.current.get(session) : undefined;
    if (startup && (action === "close" || action === "hide")) {
      const id = startup.terminalId ?? startup.operation;
      startupOperationsRef.current.delete(id);
      for (const [key, value] of pendingLaunchesRef.current)
        if (value === startup.operation) pendingLaunchesRef.current.delete(key);
      const cancelling = startup.terminalId
        ? source.discardStartup?.(startup.terminalId)
        : source.cancelSidebarLaunch?.(startup.operation);
      void cancelling?.catch(() => {
        setRemoveError("Unable to cancel launch.");
      });
      setStartingRows((current) =>
        current.filter((row) => row.id !== id && row.id !== startup.operation),
      );
      regularTileAction(tile, "hide");
      return;
    }
    regularTileAction(tile, action);
  };
  const [preferencesStore] = useState(() => createPreferencesStore(localStorage, window));
  const sharedPreferences = useSyncExternalStore(
    preferencesStore.subscribe,
    preferencesStore.getSnapshot,
  );
  const preferences = { ...sharedPreferences, expanded: layout.sidebarExpanded ?? {} };
  const revealRef = useRef<(row: BoardRow) => void>(undefined);
  const newWorktreeRef = useRef<(repository?: string) => boolean>(undefined);
  const options = useBoardOptions(source, inactive, settingsOpen);
  const save = (next: typeof preferences) => {
    try {
      if (next.expanded !== preferences.expanded) {
        const current = layoutRef.current;
        const expanded = mergeExpansion(
          current.sidebarExpanded ?? {},
          preferences.expanded,
          next.expanded,
        );
        if (expanded !== current.sidebarExpanded)
          changeLayout({ ...current, sidebarExpanded: expanded });
      }
      preferencesStore.save(sharedPreferences, next);
      clearBackground("sidebar-preferences");
    } catch {
      reportBackground("sidebar-preferences", "Unable to save sidebar preferences.");
    }
  };
  useEffect(() => {
    if (source.isReady?.() === false || source.isSidebarReady?.() === false) return;
    const current = layoutRef.current;
    const repositories = sidebarRepositories(
      rows.filter((row) => !row.home && !row.config),
      source.getSidebar?.() ??
        (source.getRepositories?.() ?? []).map((name) => ({ name, path: name, worktrees: [] })),
    );
    const sources = options && [
      ...(options.codeFolder ? [options.codeFolder] : []),
      ...rows.filter((row) => row.sourceSession).map((row) => row.repository),
    ];
    const expanded = pruneExpansion(current.sidebarExpanded ?? {}, repositories, sources);
    if (expanded !== current.sidebarExpanded)
      changeLayout({ ...current, sidebarExpanded: expanded }, true);
  }, [source, rows, layout.sidebarExpanded, changeLayout, layoutRef, options]);
  const [selection, setSelection] = useState(rows[0]?.id);
  const selected = rows.some((row) => row.id === selection) ? selection : rows[0]?.id;
  const buttonsRef = useRef(new Map<string, HTMLElement>());
  const terminalRef = useRef<HTMLElement>(null);
  const focusedSession = sessionId(leaves(layout.tree).find((tile) => tile.id === layout.focused));
  const focusedRow = rows.find((row) => row.id === focusedSession);
  const displayedId =
    focusedRow?.kind === "sample" || focusedRow?.startup ? undefined : focusedRow?.id;
  const [audioEnabled, setAudioEnabled] = useState(() => !source.windows?.audio);
  const sharedSoundFocusRef = useRef<string | undefined>(undefined);
  const soundControllerRef = useRef<ReturnType<typeof createSoundController>>(undefined);
  const soundFocusRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const audio = source.windows?.audio;
    if (!audio) return;
    let current = true,
      changed = false;
    const update = (state: WindowAudioState) => {
      if (!current) return;
      sharedSoundFocusRef.current = state.focusedId ?? undefined;
      setAudioEnabled(state.enabled);
    };
    const off = audio.onChanged((state) => {
      changed = true;
      update(state);
    });
    const offRefuse = audio.onRefuse(() => {
      soundControllerRef.current?.refuse();
    });
    void audio
      .state()
      .then((state) => {
        if (!changed) update(state);
      })
      .catch(() => {});
    return () => {
      current = false;
      off();
      offRefuse();
    };
  }, [source]);
  useEffect(() => {
    const audio = source.windows?.audio;
    if (!audio) return;
    void audio.focus(paneInactive ? null : (displayedId ?? null)).catch(() => {});
  }, [source, paneInactive, displayedId]);
  useLayoutEffect(() => {
    soundFocusRef.current = paneInactive ? undefined : displayedId;
  }, [paneInactive, displayedId]);
  useEffect(() => {
    if (!soundSetup || !audioEnabled) return;
    const controller = createSoundController(source, soundSetup, createAudioSink(), () =>
      source.windows?.audio
        ? sharedSoundFocusRef.current
        : document.hasFocus()
          ? soundFocusRef.current
          : undefined,
    );
    soundControllerRef.current = controller;
    return () => {
      controller();
      soundControllerRef.current = undefined;
    };
  }, [source, soundSetup, audioEnabled]);
  const refusePlacement = useCallback(() => {
    if (audioEnabled) soundControllerRef.current?.refuse();
    else void source.windows?.audio?.refuse().catch(() => {});
  }, [audioEnabled, source]);
  const sidebarRef = useRef<HTMLElement>(null);
  useBoardActivity(source, buttonsRef);
  const [restoreFocusRequest, setRestoreFocusRequest] = useState<TerminalFocusRestoration>();
  const wasInactiveRef = useRef(paneInactive);
  const boardFocusRef = useRef<Element | null>(null);
  const focusedInitialRowRef = useRef(false);
  useLayoutEffect(() => {
    if (!focusedInitialRowRef.current && rows.length) {
      focusedInitialRowRef.current = true;
      buttonsRef.current.values().next().value?.focus();
    }
  }, [rows]);
  useEffect(() => {
    // Child view effects queue attachment first. xterm's container stays hidden
    // until that asynchronous work completes, so queue its input focus as well.
    if (wasInactiveRef.current && !paneInactive) {
      const previous = boardFocusRef.current;
      restoreBoardFocus(previous ?? buttonsRef.current.get(selected ?? "") ?? null);
      if (
        previous?.matches(".xterm-helper-textarea") &&
        previous.closest('.terminal-tile[data-empty="false"]')
      ) {
        // The interim tile fallback must not replace the original xterm if
        // Settings reopens before queued attachment/focus has completed.
        boardFocusRef.current = previous;
        setRestoreFocusRequest(captureTerminalFocusRestoration());
      }
    }
    wasInactiveRef.current = paneInactive;
  }, [paneInactive, selected]);
  const pickPreview = async (worktree: string) => {
    setRemoveError("");
    try {
      const id = await source.previews?.pick(worktree);
      if (!id) return;
      const current = layoutRef.current;
      const next = placeContent(
        current,
        { kind: "preview", preview: id },
        false,
        placementOptions(),
      );
      if (!next) {
        await source.previews?.close(id);
        throw new Error("The tile layout has reached its size limit.");
      }
      changeLayout({ ...next, focused: current.focused, maximized: current.maximized });
    } catch (error) {
      setRemoveError(errorMessage(error, "Unable to open preview."));
    }
  };
  const open = useCallback(
    (
      row: BoardRow,
      replace = false,
      destination?: { tile: string; session: string },
      background = false,
    ) => {
      if (row.dormant && row.exited) return;
      const present = () => {
        const current = layoutRef.current;
        const own =
          destination &&
          leaves(current.tree).find(
            (tile) =>
              tile.id === destination.tile &&
              (tile.content === null || sessionId(tile) === destination.session),
          );
        const next = placeSession(
          own ? { ...current, focused: own.id } : current,
          row.id,
          replace || Boolean(own),
          {
            ...placementOptions(),
            preserveFocus: background,
          },
        );
        if (!next) {
          if (background)
            reportBackground(
              `placement:${row.id}`,
              "The tile layout has reached its size limit.",
              row.id,
            );
          else {
            refusePlacement();
            setRemoveError("The tile layout has reached its size limit.");
          }
          return;
        }
        clearBackground(`placement:${row.id}`);
        changeLayout(
          background ? { ...next, focused: current.focused, maximized: current.maximized } : next,
          background,
        );
        if (background || row.startup) return;
        setFocusRequest((value) => value + 1);
        setSelection(row.id);
        revealRef.current?.(row);
        // Selecting a row asks for terminal input focus, rather than Escape restoration.
        wasInactiveRef.current = false;
        source.markSeen(row.id);
      };
      const navigate = () => {
        if (row.recipe && !source.getSnapshot().some((current) => current.id === row.id)) return;
        if (source.windows && !background && !row.startup) {
          void source.windows
            .select(row.id)
            .then((selected) => {
              if (selected) present();
            })
            .catch(() => {
              setRemoveError("Unable to select terminal window.");
            });
        } else present();
      };
      if (!background && onCloseSettings) onCloseSettings(navigate);
      else navigate();
    },
    [
      source,
      onCloseSettings,
      changeLayout,
      placementOptions,
      layoutRef,
      setFocusRequest,
      reportBackground,
      refusePlacement,
      setSelection,
      clearBackground,
      setRemoveError,
    ],
  );
  const initialSessionOpenedRef = useRef(false);
  useEffect(() => {
    const id = source.windows?.initialSession;
    const row = rows.find((row) => row.id === id);
    if (!initialSessionOpenedRef.current && row) {
      initialSessionOpenedRef.current = true;
      void Promise.resolve().then(() => {
        open(row);
      });
    }
  }, [source, rows, open]);
  const command = (value: SidebarCommand, space?: string) => {
    actionOriginRef.current = captureErrorFocus();
    setRemoveError("");
    setPrune(undefined);
    if (
      value.kind === "launch" ||
      value.kind === "machine-launch" ||
      value.kind === "repository-launch" ||
      value.kind === "home-shell"
    ) {
      const key = JSON.stringify([value, space ?? null]);
      if (pendingLaunchesRef.current.has(key)) return Promise.resolve();
      const id = `launch_${crypto.randomUUID()}`;
      pendingLaunchesRef.current.set(key, id);
      startupOperationsRef.current.set(id, { operation: id });
      const previous =
        value.kind === "launch"
          ? source
              .getSnapshot()
              .find(
                (row) =>
                  rowRepository(row) === value.repository &&
                  rowWorktree(row) === value.worktree &&
                  row.placement?.kind === "remote" &&
                  !row.orchestration,
              )
          : undefined;
      const host =
        "host" in value
          ? value.host
          : value.kind === "launch"
            ? (source
                .getSidebar?.()
                .flatMap((repo) => repo.worktrees)
                .find((tree) => tree.path === value.worktree)?.host ??
              (previous?.placement?.kind === "remote" ? previous.placement.host : null))
            : null;
      const machine = source.getMachines?.().find((entry) => entry.host === host);
      const run = "run" in value ? value.run : "shell";
      const startup = {
        label: `Starting on ${machine?.name ?? (host || "Local")}…`,
        remote: host !== null,
        since: Date.now(),
      };
      const row: BoardRow = {
        id,
        kind: run === "shell" ? "shell" : "agent",
        agent: run,
        repository: "repository" in value ? value.repository : (machine?.name ?? "Local"),
        branch: value.kind === "launch" ? value.worktree : "Home",
        ...("repository" in value
          ? {
              repositoryPath: value.repository,
              worktree: value.kind === "launch" ? value.worktree : value.repository,
            }
          : { home: true, machine: true }),
        ...(host ? { placement: { kind: "remote", host } } : {}),
        state: "working",
        reason: "Starting…",
        rate: 0,
        waitingSince: 0,
        seen: false,
        tail: [],
        startup,
      };
      const defer =
        Boolean(source.cancelSidebarLaunch) &&
        (value.kind === "launch" || value.kind === "repository-launch") &&
        value.run !== "shell";
      const place = () => {
        setStartingRows((current) => [...current, row]);
        open(row, false, space ? { tile: space, session: "" } : undefined);
        if (leaves(layoutRef.current.tree).some((tile) => sessionId(tile) === id)) return true;
        pendingLaunchesRef.current.delete(key);
        startupOperationsRef.current.delete(id);
        setStartingRows((current) => current.filter((entry) => entry.id !== id));
        return false;
      };
      if (!defer && !place()) return Promise.resolve();
      const failed = (message: string) => {
        if (defer && !leaves(layoutRef.current.tree).some((tile) => sessionId(tile) === id))
          place();
        pendingLaunchesRef.current.delete(key);
        if (!leaves(layoutRef.current.tree).some((tile) => sessionId(tile) === id)) {
          startupOperationsRef.current.delete(id);
          setStartingRows((current) => current.filter((row) => row.id !== id));
          setRemoveError(message);
          return;
        }
        setStartingRows((current) =>
          current.map((row) =>
            row.id === id
              ? { ...row, state: "failed", exited: true, startup: { ...startup, error: message } }
              : row,
          ),
        );
        failStartup(id);
      };
      let launchStarted = !source.cancelSidebarLaunch;
      let presented = () => {};
      const presentation = new Promise<void>((resolve) => {
        presented = resolve;
      });
      const started = () => {
        if (launchStarted) return;
        launchStarted = true;
        if (defer && !place())
          void source.cancelSidebarLaunch?.(id).catch(() => {
            setRemoveError("Unable to cancel launch.");
          });
        presented();
      };
      void (
        (source.cancelSidebarLaunch
          ? source.sidebarCommand?.(value, { id, started })
          : source.sidebarCommand?.(value)) ?? Promise.resolve()
      )
        .then((result) => {
          if (pendingLaunchesRef.current.get(key) !== id) {
            if (result)
              void source.discardStartup?.(result.terminalId).catch(() => {
                setRemoveError("Unable to cancel launch.");
              });
            return;
          }
          if (!result && !launchStarted) {
            pendingLaunchesRef.current.delete(key);
            startupOperationsRef.current.delete(id);
            const tile = leaves(layoutRef.current.tree).find((leaf) => sessionId(leaf) === id);
            if (tile) regularTileAction(tile.id, "hide");
            setStartingRows((current) => current.filter((entry) => entry.id !== id));
            return;
          }
          const created = result
            ? source.getSnapshot().find((entry) => entry.id === result.terminalId)
            : undefined;
          if (!created) {
            failed("Launch was cancelled or refused.");
            return;
          }
          const current = layoutRef.current;
          const tile = leaves(current.tree).find((leaf) => sessionId(leaf) === id);
          startupOperationsRef.current.delete(id);
          if (!tile) {
            pendingLaunchesRef.current.delete(key);
            setStartingRows((current) => current.filter((row) => row.id !== id));
            return;
          }
          startupOperationsRef.current.set(created.id, { operation: id, terminalId: created.id });
          completeStartup(id, created.id);
          if (current.focused === tile.id) {
            setSelection(created.id);
            setFocusRequest((value) => value + 1);
            source.markSeen(created.id);
          }
          setStartingRows((current) =>
            current.map((entry) =>
              entry.id === id ? { ...created, startup: { ...startup, pending: false } } : entry,
            ),
          );
        })
        .catch((error: unknown) => {
          if (pendingLaunchesRef.current.get(key) !== id) {
            if (applicationErrorCode(error) === "launch-cancel-incomplete")
              setRemoveError(errorMessage(error));
            return;
          }
          failed(errorMessage(error, commandFailures[value.kind]));
        })
        .finally(presented);
      return presentation;
    }
    const before = new Set(source.getSnapshot().map((row) => row.id));
    const original =
      value.kind === "restart"
        ? leaves(layoutRef.current.tree).find((tile) => sessionId(tile) === value.id)
        : undefined;
    const destination = space
      ? { tile: space, session: "" }
      : original && sessionId(original)
        ? { tile: original.id, session: sessionId(original) ?? "" }
        : undefined;
    return (source.sidebarCommand?.(value) ?? Promise.resolve())
      .then(() => {
        if (value.kind === "resume" || value.kind === "new-conversation") {
          const resumed = source.getSnapshot().find((row) => row.id === value.id && !row.exited);
          if (resumed) open(resumed, true);
        }
        if (
          value.kind === "resume-id" ||
          value.kind === "restart" ||
          value.kind === "config-launch"
        ) {
          const created = source
            .getSnapshot()
            .find((row) => !before.has(row.id) && (value.kind !== "config-launch" || row.config));
          if (created) {
            open(created, false, destination);
            const name = value.kind === "restart" ? preferences.names[value.id] : undefined;
            if (name) {
              const renamed = renameSession(preferences, created.id, name);
              save({
                ...renamed,
                expanded: {
                  ...renamed.expanded,
                  [repositoryKey(rowRepository(created))]: true,
                  [worktreeKey(rowWorktree(created))]: true,
                },
              });
            }
          }
        }
      })
      .catch((error: unknown) => {
        if (value.kind === "resume-id") throw error;
        setRemoveError(errorMessage(error, commandFailures[value.kind]));
        if (value.kind === "remove-worktree" && applicationErrorCode(error) === "worktree-prunable")
          setPrune(value);
      });
  };
  useBoardCommands({
    source,
    inactive,
    focusedRow,
    setRemoveError,
    selected,
    open,
    onSettings,
    onCloseSettings,
    settingsOpen,
    tileAction,
    changeLayout,
    layoutRef,
    setFocusRequest,
    toggleSidebarRef,
    newWorktreeRef,
    sidebarRef,
    buttonsRef,
    setLogOpen,
    command,
  });
  useEffect(() => {
    void source.appMenu
      ?.setView({
        available: !inactive && !settingsOpen,
        configAvailable: !inactive,
        maximized: Boolean(layout.maximized),
        sidebarCollapsed: sidebarCompact,
        tiles: terminals(layout.tree).length,
      })
      .catch((error: unknown) => {
        console.error("Unable to update menu state:", error);
      });
  }, [source, inactive, settingsOpen, layout, sidebarCompact]);
  const arrivalsRef = useRef(new Map<string, boolean>());
  const placeArrivals = useEffectEvent(() => {
    for (const [id, background] of arrivalsRef.current) {
      const row = source.getSnapshot().find((row) => row.id === id);
      if (!row) continue;
      arrivalsRef.current.delete(id);
      if (background) open(row, false, undefined, true);
      else if (!inactive) {
        const visible = leaves(layoutRef.current.tree).some((tile) => sessionId(tile) === row.id);
        open(row, !visible);
      }
    }
  });
  useEffect(
    () =>
      source.subscribe(() => {
        placeArrivals();
      }),
    [source],
  );
  useEffect(
    () =>
      source.appMenu?.onSession((id, background) => {
        if (!background && inactive) return;
        // Launch completion can reach main before the refreshed row reaches this board.
        arrivalsRef.current.set(id, background === true);
        if (arrivalsRef.current.size > 256) {
          const oldest = arrivalsRef.current.keys().next().value;
          if (oldest) arrivalsRef.current.delete(oldest);
        }
        placeArrivals();
      }),
    [source, inactive],
  );
  return (
    <main
      className="board-home"
      onFocusCapture={(event) => {
        if (!paneInactive) boardFocusRef.current = event.target;
      }}
      data-dragging={Boolean(drag || incomingDrag)}
      data-preview-covered={decisionSession ? "decisions" : paneInactive}
      ref={boardRef}
      aria-label="Board"
      hidden={inactive}
      inert={inactive}
      onDragStart={(event) => {
        if (
          paneInactive ||
          !(event.target instanceof HTMLElement) ||
          event.target.closest("button:not([data-drag-preview]), input")
        ) {
          event.preventDefault();
          return;
        }
        const session =
          event.target.closest<HTMLElement>("[data-drag-session]")?.dataset["dragSession"];
        const preview =
          event.target.closest<HTMLElement>("[data-drag-preview]")?.dataset["dragPreview"];
        const tile = event.target
          .closest<HTMLElement>(".tile-title")
          ?.closest<HTMLElement>("[data-tile]")?.dataset["tile"];
        if (!session && !preview && !tile) {
          event.preventDefault();
          return;
        }
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", "Foom tile");
        const origin: TileDrag = session
          ? { kind: "session", id: session }
          : preview
            ? { kind: "preview", id: preview }
            : { kind: "tile", id: tile ?? "" };
        setDrag(origin);
        const content = session
          ? { kind: "terminal" as const, id: session }
          : preview
            ? { kind: "preview" as const, id: preview }
            : (() => {
                const item = leaves(layoutRef.current.tree).find(
                  (leaf) => leaf.id === tile,
                )?.content;
                return item
                  ? { kind: item.kind, id: item.kind === "terminal" ? item.session : item.preview }
                  : undefined;
              })();
        const gesture = {};
        dragGestureRef.current = gesture;
        if (content)
          void source.windows?.moves
            ?.beginDrag(content)
            .then((token) => {
              if (dragGestureRef.current === gesture) dragTokenRef.current = token;
              else void source.windows?.moves?.endDrag(token).catch(() => {});
            })
            .catch(() => {});
      }}
      onDragEnd={endDrag}
      onKeyDownCapture={(event) => {
        if (drag && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          endDrag();
        }
      }}
    >
      {actionMessage && (
        <ActionError
          returnFocus={() => actionOriginRef.current}
          message={actionMessage}
          close={() => {
            setRemoveError("");
          }}
          fix={
            prune
              ? {
                  label: "Prune",
                  run: () => {
                    void command({ ...prune, kind: "prune-worktree" });
                  },
                }
              : undefined
          }
        />
      )}
      <div className="board-workspace">
        <Sidebar
          configPanelRef={configPanelRef}
          width={layout.sidebarWidth}
          setWidth={(sidebarWidth) => {
            changeLayout({ ...layoutRef.current, sidebarWidth });
          }}
          collapsed={layout.sidebarCollapsed ?? false}
          setCollapsed={(sidebarCollapsed) => {
            changeLayout({ ...layoutRef.current, sidebarCollapsed });
          }}
          toggleRef={toggleSidebarRef}
          onCompact={setSidebarCompact}
          dragging={Boolean(drag)}
          source={source}
          otherViews={otherViews}
          tileNumbers={
            new Map(
              terminals(layout.tree).flatMap((tile, index) =>
                contentId(tile.content)
                  ? [
                      [
                        contentId(tile.content) ?? "",
                        { number: index + 1, focused: tile.id === layout.focused },
                      ],
                    ]
                  : [],
              ),
            )
          }
          previews={previews}
          pickPreview={pickPreview}
          openPreview={(id) => {
            acknowledgePreview(id);
            const tile = leaves(layoutRef.current.tree).find(
              (tile) => tile.content?.kind === "preview" && tile.content.preview === id,
            );
            if (tile) {
              changeLayout({ ...layoutRef.current, focused: tile.id });
              setFocusRequest((value) => value + 1);
            } else {
              const next = placeContent(
                layoutRef.current,
                { kind: "preview", preview: id },
                false,
                placementOptions(),
              );
              if (next) {
                changeLayout(next);
                setFocusRequest((value) => value + 1);
              } else {
                refusePlacement();
                setRemoveError("The tile layout has reached its size limit.");
              }
            }
          }}
          revealRef={revealRef}
          {...(onSettings ? { openSettings: onSettings } : {})}
          inactive={inactive}
          rows={liveRows}
          decisionCount={countFor}
          preferences={preferences}
          save={save}
          selected={selected}
          buttons={buttonsRef}
          sidebar={sidebarRef}
          open={open}
          focus={setSelection}
          newWorktreeRef={newWorktreeRef}
          command={command}
          options={options}
          footerActions={
            <>
              {source.messageBoard && (
                <button
                  type="button"
                  className="message-board-toggle"
                  title="Board"
                  aria-label={
                    decisionTotal > 0
                      ? `Open message board, ${decisionLabel(decisionTotal)}`
                      : "Open message board"
                  }
                  aria-pressed={boardShown}
                  onClick={() => {
                    const show = () => {
                      setLogOpen(false);
                      setBoardOpen((value) => !value);
                    };
                    if (onCloseSettings) onCloseSettings(show);
                    else show();
                  }}
                >
                  Board
                  {decisionTotal > 0 && (
                    <span className="decision-count" aria-hidden="true">
                      {" ◇ "}
                      {decisionTotal}
                    </span>
                  )}
                </button>
              )}
              {approvalCount > 0 && (
                <button
                  type="button"
                  className="approvals-waiting"
                  onClick={() => {
                    void source.confirmations?.openApprovals?.().catch(() => {});
                  }}
                >
                  <span aria-hidden="true">● </span>
                  {approvalCount} {approvalCount === 1 ? "approval" : "approvals"} waiting
                </button>
              )}
            </>
          }
          footer={<SidebarControls source={soundSetup} />}
        />
        {!logOpen && (
          <ConfigThemeLauncherContext
            value={() => {
              configPanelRef.current?.();
            }}
          >
            {settingsView}
          </ConfigThemeLauncherContext>
        )}
        {boardShown && source.messageBoard && (
          <MessageBoardPanel
            api={source.messageBoard}
            subscribe={source.subscribe}
            decisions={counts}
            openDecisions={openDecisions}
            close={() => {
              setBoardOpen(false);
            }}
          />
        )}
        {decisionSession && source.messageBoard && (
          <DecisionsDialog
            session={decisionSession}
            api={source.messageBoard}
            openPreview={
              openDecisionPreview &&
              (async (address) => {
                const maximized = layoutRef.current.maximized;
                const opened = await openDecisionPreview(address);
                const current = layoutRef.current;
                if (opened && maximized && current.maximized === maximized)
                  changeLayout({ ...current, maximized: null }, true);
                return opened;
              })
            }
            subscribe={source.subscribe}
            close={closeDecisions}
          />
        )}
        {logOpen && source.actionLog && (
          <ActionLog
            api={source.actionLog}
            subscribe={source.subscribe}
            close={() => {
              setLogOpen(false);
            }}
          />
        )}
        <section
          hidden={settingsOpen}
          inert={settingsOpen}
          className="board-terminal"
          aria-label="Terminal pane"
          tabIndex={-1}
          ref={terminalRef}
        >
          {updateSource && <UpdateNotices source={updateSource} />}
          {splitRefusal && (
            <div className="tile-paste-result" role="status">
              {splitRefusal}
            </div>
          )}
          <TileArea
            measure={() => placementOptions().metrics}
            dropLayout={(next) => {
              changeLayout(next);
              setFocusRequest((value) => value + 1);
            }}
            drag={drag}
            foreign={incomingDrag}
            endDrag={endDrag}
            source={source}
            layout={layout}
            focusRequest={focusRequest}
            restoreFocusRequest={restoreFocusRequest}
            setLayout={changeLayout}
            resizeLayout={(next, commit) => {
              const count = leaves(layoutRef.current.tree).length;
              changeLayout(next, false, !commit);
              if (commit && leaves(layoutRef.current.tree).length < count)
                setFocusRequest((value) => value + 1);
            }}
            rows={rows}
            decisionsHidden={Boolean(decisionSession)}
            decisionCount={countFor}
            openDecisions={(row) => {
              const repository = orchestrators?.[row.id];
              if (repository) openDecisions(repository, row.repository);
            }}
            startupReady={(id) => {
              const operation = startupOperationsRef.current.get(id)?.operation;
              startupOperationsRef.current.delete(id);
              for (const [key, value] of pendingLaunchesRef.current)
                if (value === operation) pendingLaunchesRef.current.delete(key);
              setStartingRows((current) => current.filter((row) => row.id !== id));
            }}
            previews={previews}
            arrivals={arrivals}
            acknowledgePreview={acknowledgePreview}
            preferences={preferences}
            inactive={paneInactive}
            action={(tile, action) => {
              if (action === "popout") {
                const content = leaves(layoutRef.current.tree).find(
                  (item) => item.id === tile,
                )?.content;
                const moving =
                  content?.kind === "preview"
                    ? source.previews?.popout?.(content.preview)
                    : content?.kind === "terminal"
                      ? source.windows?.popout(content.session)
                      : undefined;
                void moving?.catch(() => {
                  setRemoveError("Unable to move tile to a new window.");
                });
              } else if (action === "new-shell") {
                void command({ kind: "home-shell" }, tile);
              } else tileAction(tile, action);
            }}
          />
        </section>
      </div>
    </main>
  );
}
