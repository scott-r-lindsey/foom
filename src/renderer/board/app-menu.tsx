import { useBoardRead } from "../data/view-hooks";
import { restoreBoardFocus } from "../focus-restore";
import { ActionError } from "../error-presentation";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AppMenuApi, CommandItem } from "../../shared/app-menu";
import { Chevron, RowMenu } from "./row-menu";
import { ShortcutSheet } from "./shortcut-sheet";
import type { RowAction } from "./row-menu";
/** Save focus and both form-control and document selections before menu buttons take focus. */
function captureFocus(): () => void {
  const target = document.activeElement;
  const input =
    target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
      ? target
      : undefined;
  const start = input?.selectionStart;
  const end = input?.selectionEnd;
  const direction = input?.selectionDirection;
  const selection = window.getSelection();
  const range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : undefined;
  return () => {
    restoreBoardFocus(target);
    if (!(target instanceof HTMLElement) || !target.isConnected) return;
    if (input && start != null && end != null)
      input.setSelectionRange(start, end, direction ?? undefined);
    // A form selection is not a DOM Range. Restoring a collapsed document range
    // would clear the input caret/selection we just restored.
    if (range && !range.collapsed && range.commonAncestorContainer.isConnected) {
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
  };
}
/** Submenu and Size rows act through their items; refs start with nothing to restore. */
const nothing = () => undefined;
export function AppMenu({
  api,
  development,
}: {
  api?: AppMenuApi | undefined;
  development?: boolean | undefined;
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [commandError, setCommandError] = useState("");
  const restoreFocusRef = useRef<() => void>(nothing);
  const restoreSheetFocusRef = useRef<() => void>(nothing);
  const { query: menu, refresh } = useBoardRead(
    api,
    "app-menu",
    { menuOpen },
    menuOpen ? api?.commands : undefined,
  );
  const { query: shortcuts } = useBoardRead(
    api,
    "shortcuts",
    { sheetOpen },
    sheetOpen ? api?.shortcuts : undefined,
  );
  const entries = menu.data;
  const sheet = shortcuts.data;
  const close = useCallback(() => {
    setMenuOpen(false);
  }, []);
  const load = useCallback(() => {
    refresh();
    setMenuOpen(true);
  }, [refresh]);
  const error = menu.isError
    ? "Unable to open application menu."
    : shortcuts.isError
      ? "Unable to show keyboard shortcuts."
      : commandError;
  const open = useCallback(() => {
    // Reopening with Alt/F10 while already in the menu must retain its original target.
    if (
      !(document.activeElement instanceof Element) ||
      !document.activeElement.closest(".app-menu, .row-submenu")
    )
      restoreFocusRef.current = captureFocus();
    load();
  }, [load]);
  useEffect(() => api?.onOpen(open), [api, open]);
  useEffect(
    () =>
      api?.onShortcuts(() => {
        restoreSheetFocusRef.current = captureFocus();
        setSheetOpen(true);
      }),
    [api],
  );
  const select = useCallback(
    (action: RowAction) => {
      close();
      restoreFocusRef.current();
      void action.run();
    },
    [close],
  );
  const wordmark = <span aria-hidden="true">foom</span>;
  const command = (item: CommandItem, step = false): RowAction => ({
    label: item.label,
    hint: item.shortcut,
    disabled: !item.enabled,
    checked: item.checked,
    ...(item.badge ? { badge: item.badge } : {}),
    run: async () => {
      try {
        await api?.execute(item.id);
        if (step) load();
      } catch {
        setCommandError("Unable to run this command.");
      }
    },
  });
  const actions = (entries ?? []).map((entry): RowAction | null => {
    if (!entry) return null;
    if (entry.kind === "submenu")
      return {
        label: entry.label,
        submenu: entry.items.map((item) => item && command(item)),
        run: nothing,
      };
    if (entry.kind === "size")
      return {
        label: entry.label,
        // The menu stays open; the row shows the size main settled on.
        stepper: {
          value: `${String(entry.scale)}%`,
          decrease: command(entry.smaller, true),
          increase: command(entry.bigger, true),
        },
        run: nothing,
      };
    return command(entry);
  });
  return (
    <>
      <h1 className="wordmark" aria-label={development ? "foom dev" : "foom"}>
        {api ? (
          <button
            ref={setAnchor}
            className="wordmark-menu"
            type="button"
            aria-label="Foom menu"
            aria-haspopup="menu"
            aria-expanded={Boolean(entries)}
            onPointerDown={(event) => {
              // Keep the edit target and its selection until open() captures them.
              if (event.button === 0) event.preventDefault();
            }}
            onClick={() => {
              if (entries) close();
              else open();
            }}
          >
            {wordmark}
            <Chevron direction="down" />
          </button>
        ) : (
          wordmark
        )}
        {development && <span className="dev-profile">Dev</span>}
      </h1>
      {entries && anchor && (
        <RowMenu
          anchor={anchor}
          actions={actions}
          close={close}
          placement="below"
          label="Foom"
          keepOnResize
          onAction={select}
        />
      )}
      {sheet && (
        <ShortcutSheet
          groups={sheet}
          close={() => {
            setSheetOpen(false);
            restoreSheetFocusRef.current();
          }}
        />
      )}
      {error && (
        <ActionError
          message={error}
          close={() => {
            if (menu.isError) close();
            if (shortcuts.isError) setSheetOpen(false);
            setCommandError("");
          }}
        />
      )}
    </>
  );
}
