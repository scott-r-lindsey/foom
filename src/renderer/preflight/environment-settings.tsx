import { applicationErrorCode } from "../../shared/application-errors";
import { useEnvironmentView } from "../data/view-hooks";
import { builtinAgent } from "../../shared/providers/catalog";
import { useEffect, useMemo, useRef, useState } from "react";
import type { FocusEvent, Ref } from "react";
import type {
  EnvironmentApi,
  EnvironmentCandidate,
  EnvironmentRow,
  EnvironmentScope,
  EnvironmentState,
} from "../../shared/environment";
import {
  LOOPBACK,
  environmentProblem,
  foldName,
  hasUrlCredentials,
  isPathName,
  isProxyName,
  nameProblem,
} from "../../shared/environment-rules";
import { AgentBadge } from "../board/agent-badge";
import { message } from "./message";

function scopeLabel(scope: EnvironmentScope): string {
  return scope === "all" ? "All sessions" : (builtinAgent(scope)?.name ?? scope);
}

/** A row being edited. `saved` is its name in main, or null before its first save. */
interface Draft {
  key: number;
  saved: string | null;
  name: string;
  /** Null while a saved secret stays masked. */
  value: string | null;
  secret: boolean;
  revision?: number | undefined;
  dirty: boolean;
  error: string;
}
type Drafts = Record<"all", Draft[]> & Record<EnvironmentScope, Draft[]>;
type SavedRow = Pick<Draft, "saved" | "revision">;
const submittedEdits = new Set<Promise<unknown>>();

export async function flushEnvironmentEdits(): Promise<void> {
  await Promise.allSettled([...submittedEdits]);
}

/** What a save sent, so its reply keeps edits made while it was in flight. */
function rowsFor<T>(lists: Readonly<Record<string, readonly T[]>>, scope: string): readonly T[] {
  return lists[scope] ?? [];
}

interface Sent {
  key: number;
  name: string;
  value: string | null;
  secret: boolean;
}

let nextKey = 0;
function draft(row: EnvironmentRow): Draft {
  return { key: nextKey++, saved: row.name, ...row, dirty: false, error: "" };
}
function drafts(state: EnvironmentState): Drafts {
  const result: Drafts = { all: [] };
  for (const scope of Object.keys(state.lists))
    result[scope] = rowsFor(state.lists, scope).map(draft);
  return result;
}

function LockIcon() {
  return (
    <svg viewBox="0 0 14 14" aria-hidden="true">
      <rect x="3" y="6.5" width="8" height="5.5" rx="1" />
      <path d="M4.75 6.5V4.75a2.25 2.25 0 0 1 4.5 0V6.5" />
    </svg>
  );
}
function CrossIcon() {
  return (
    <svg viewBox="0 0 14 14" aria-hidden="true">
      <path d="M4 4l6 6M10 4l-6 6" />
    </svg>
  );
}

/**
 * Settings → Environment: one list for all sessions and one per agent, edited in place.
 * A valid row saves when focus leaves it. Main validates again and never returns a
 * saved secret; this view only shows the shared rules' reasons early.
 */
export function EnvironmentSettings({
  source,
  headingRef,
  scope: selectedScope,
  scopes = ["all"],
  label,
  onAgents,
}: {
  source: EnvironmentApi;
  headingRef?: Ref<HTMLHeadingElement>;
  scope?: EnvironmentScope;
  scopes?: readonly EnvironmentScope[];
  label?: string;
  onAgents?: () => void;
}) {
  const query = useEnvironmentView(source, () => source.environmentState());
  const state = query.data;
  const setState = query.setData;
  const [lists, setLists] = useState<Drafts>();
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [candidates, setCandidates] = useState<readonly EnvironmentCandidate[] | "reading">();
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const statusTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const rowWrites = useRef(new Map<number, Promise<SavedRow | undefined>>()).current;

  // Track identity without retaining a second copy of the queried environment.
  const revision = useMemo(() => (state ? Symbol() : undefined), [state]);
  const [draftBaseline, setDraftBaseline] = useState<symbol>();
  if (state && revision !== draftBaseline) {
    setDraftBaseline(revision);
    setLists((previous) => {
      const next = drafts(state);
      if (selectedScope && !next[selectedScope]) next[selectedScope] = [];
      if (!previous) return next;
      const savedName = (row: Draft) =>
        row.saved === null ? null : foldName(row.saved, state.windows);
      for (const scope of new Set([...Object.keys(next), ...Object.keys(previous)])) {
        const savedRows = rowsFor(next, scope);
        const oldRows = rowsFor(previous, scope);
        const savedNames = new Set(savedRows.map(savedName));
        next[scope] = [
          ...savedRows.map((row) => {
            const old = oldRows.find((entry) => savedName(entry) === savedName(row));
            if (!old) return row;
            return old.dirty
              ? { ...old, saved: row.saved, revision: row.revision }
              : { ...row, key: old.key };
          }),
          ...oldRows.filter(
            (row) => row.saved === null || (row.dirty && !savedNames.has(savedName(row))),
          ),
        ];
      }
      return next;
    });
  }
  useEffect(
    () => () => {
      clearTimeout(statusTimerRef.current);
    },
    [],
  );

  if (!state || !lists)
    return (
      <>
        <h2 ref={headingRef} tabIndex={-1}>
          Environment
        </h2>
        {(error || query.isError) && (
          <p className="preflight-error" role="alert">
            {error || "Unable to update settings."}
          </p>
        )}
      </>
    );

  const windows = state.windows;
  const fold = (name: string) => foldName(name, windows);
  const saved = () => {
    setStatus("Saved for new sessions");
    clearTimeout(statusTimerRef.current);
    statusTimerRef.current = setTimeout(() => {
      setStatus("");
    }, 2200);
  };
  const update = (scope: EnvironmentScope, key: number, change: Partial<Draft>) => {
    setLists((current) =>
      current
        ? {
            ...current,
            [scope]: rowsFor(current, scope).map((row) =>
              row.key === key ? { ...row, ...change } : row,
            ),
          }
        : current,
    );
  };
  const drop = (scope: EnvironmentScope, key: number) => {
    setLists((current) =>
      current
        ? { ...current, [scope]: rowsFor(current, scope).filter((row) => row.key !== key) }
        : current,
    );
  };
  /**
   * Takes main's rows for a scope, keeping unsaved edits, including edits made to the saving
   * row after its save was sent.
   */
  const accept = (
    reply: EnvironmentState,
    scope: EnvironmentScope,
    sent?: Sent,
    removed?: number,
  ) => {
    // Live command replies acknowledge only the sent draft. Reconcile against the
    // latest ordered snapshot, including publications that arrived while awaiting.
    const next = source.views ? query.getData() : reply;
    if (!next) return;
    const key = sent?.key;
    setState(next);
    setLists((current) => {
      if (!current) return drafts(next);
      const kept = rowsFor(current, scope).filter((entry) => entry.key !== removed);
      const rows = rowsFor(next.lists, scope).map((row) => {
        if (sent && fold(row.name) === fold(sent.name)) {
          const entry = kept.find((candidate) => candidate.key === sent.key);
          if (!entry) return draft(row);
          const newer =
            entry.name.trim() !== sent.name ||
            entry.value !== sent.value ||
            entry.secret !== sent.secret;
          return newer
            ? { ...entry, saved: row.name, revision: row.revision }
            : { ...draft(row), key: entry.key };
        }
        const existing = kept.find(
          (entry) =>
            entry.key !== key &&
            entry.dirty &&
            entry.saved !== null &&
            fold(entry.saved) === fold(row.name),
        );
        if (existing) return { ...existing, saved: row.name, revision: row.revision };
        // Keep keys, so a focused row is not remounted when another row saves.
        const same = kept.find(
          (entry) =>
            entry.key !== key && entry.saved !== null && fold(entry.saved) === fold(row.name),
        );
        return same ? { ...draft(row), key: same.key } : draft(row);
      });
      const savedNames = new Set(rows.map((row) => row.saved));
      const unsaved = kept.filter(
        (entry) =>
          entry.key !== key &&
          (entry.saved === null || (entry.dirty && !savedNames.has(entry.saved))),
      );
      return { ...current, [scope]: [...rows, ...unsaved] };
    });
  };

  const problem = (scope: EnvironmentScope, row: Draft, index: number): string => {
    if (row.error) return row.error;
    const name = row.name.trim();
    if (!name && !row.value) return "";
    if (!name) return "Enter a name";
    const reason =
      row.value === null ? nameProblem(name) : environmentProblem(name, row.value, windows);
    if (reason) return reason;
    if (
      rowsFor(lists, scope).some((other, j) => j < index && fold(other.name.trim()) === fold(name))
    )
      return `${name} is already in this list`;
    if ((row.secret || (row.value !== null && hasUrlCredentials(row.value))) && !state.secrets)
      return "Secrets need the system keychain, which is unavailable";
    return "";
  };

  const reportRowError = async (scope: EnvironmentScope, row: Draft, caught: unknown) => {
    if (applicationErrorCode(caught) === "settings-edit-conflict") {
      const latest = await source.environmentState().catch(() => undefined);
      if (latest) {
        const current = rowsFor(latest.lists, scope).find(
          (entry) => row.saved !== null && fold(entry.name) === fold(row.saved),
        );
        const savedValue = current
          ? current.secret
            ? "Saved value is secret."
            : `Saved value: ${current.value ?? ""}`
          : "The saved variable was removed.";
        update(scope, row.key, {
          saved: current?.name ?? null,
          revision: current?.revision,
          error: `${message(caught)} ${savedValue}`,
        });
        return;
      }
    }
    update(scope, row.key, { error: message(caught) });
  };

  const saveRow = async (scope: EnvironmentScope, row: Draft): Promise<SavedRow | undefined> => {
    const name = row.name.trim();
    if (!name && !row.value) {
      if (row.saved === null) {
        drop(scope, row.key);
        return;
      }
      try {
        accept(
          await source.removeEnvironment(
            scope,
            row.saved,
            ...(row.revision === undefined ? [] : ([row.revision] as const)),
          ),
          scope,
          undefined,
          row.key,
        );
        saved();
      } catch (caught) {
        await reportRowError(scope, row, caught);
      }
      return;
    }
    try {
      const sent = { key: row.key, name, value: row.value, secret: row.secret };
      const next = await source.saveEnvironment({
        scope,
        previous: row.saved,
        ...(row.revision === undefined ? {} : { revision: row.revision }),
        name,
        value: row.value,
        secret: row.secret,
      });
      accept(next, scope, sent);
      saved();
      const savedRow = rowsFor(next.lists, scope).find((entry) => fold(entry.name) === fold(name));
      return savedRow && { saved: savedRow.name, revision: savedRow.revision };
    } catch (caught) {
      await reportRowError(scope, row, caught);
    }
  };

  const commit = (scope: EnvironmentScope, row: Draft) => {
    const index = rowsFor(lists, scope).findIndex((entry) => entry.key === row.key);
    if ((row.name.trim() || row.value) && (!row.dirty || problem(scope, row, index))) return;
    const previous = rowWrites.get(row.key);
    const pending = previous
      ? previous.then((baseline) => baseline && saveRow(scope, { ...row, ...baseline }))
      : saveRow(scope, row);
    rowWrites.set(row.key, pending);
    const finish = () => {
      if (rowWrites.get(row.key) === pending) rowWrites.delete(row.key);
      submittedEdits.delete(pending);
    };
    submittedEdits.add(pending);
    void pending.then(finish, finish);
  };

  const leave = (scope: EnvironmentScope, key: number) => (event: FocusEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget)) return;
    if (!event.relatedTarget && !document.hasFocus()) return;
    const row = rowsFor(lists, scope).find((entry) => entry.key === key);
    if (row) commit(scope, row);
  };

  const proxied = Object.values(lists).some((rows) =>
    rows.some((row) => isProxyName(row.name.trim()) && row.value !== ""),
  );

  const rowView = (scope: EnvironmentScope, row: Draft, index: number) => {
    const reason = problem(scope, row, index);
    const name = row.name.trim();
    const label = name || "New variable";
    const forced =
      (row.value !== null && hasUrlCredentials(row.value)) ||
      (row.value === null && row.secret && isProxyName(name));
    const overrides =
      scope !== "all" &&
      name !== "" &&
      lists.all.some((other) => fold(other.name.trim()) === fold(name));
    const suffix = isPathName(name)
      ? windows
        ? ";%PATH%"
        : ":$PATH"
      : name.toUpperCase() === "NO_PROXY" && proxied
        ? `,${LOOPBACK.join(",")}`
        : "";
    const edit = (change: Partial<Draft>) => {
      const value = change.value ?? row.value;
      update(scope, row.key, {
        ...change,
        dirty: true,
        error: "",
        ...(value !== null && hasUrlCredentials(value) ? { secret: true } : {}),
      });
    };
    return (
      <div
        key={row.key}
        className={`environment-row${reason ? " invalid" : ""}`}
        data-environment-key={row.key}
        role="group"
        aria-label={label}
        onBlur={leave(scope, row.key)}
      >
        <div className="environment-name">
          <input
            value={row.name}
            placeholder="NAME"
            aria-label="Variable name"
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => {
              edit({ name: event.target.value.replace(/\s/g, "") });
            }}
          />
          {overrides && <span className="environment-tag">overrides all</span>}
        </div>
        {row.value === null ? (
          <div className="environment-masked">
            <span aria-label="Saved secret">••••••••</span>
            <button
              type="button"
              onClick={() => {
                edit({ value: "" });
              }}
            >
              Replace
            </button>
          </div>
        ) : (
          <div className="environment-value">
            <input
              type={row.secret ? "password" : "text"}
              value={row.value}
              placeholder="value"
              aria-label={`${label} value`}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => {
                edit({ value: event.target.value });
              }}
            />
            {suffix && <span className="environment-suffix">{suffix}</span>}
          </div>
        )}
        <button
          type="button"
          className="environment-icon"
          aria-label="Secret"
          title="Secret"
          aria-pressed={row.secret}
          disabled={forced || (!row.secret && !state.secrets)}
          onClick={() => {
            const secret = !row.secret;
            // A masked secret is never read back; making it plain needs a new value.
            edit(row.value === null ? { secret, value: "" } : { secret });
            if (row.saved !== null && row.value !== null && !reason)
              commit(scope, { ...row, secret, dirty: true });
          }}
        >
          <LockIcon />
        </button>
        <button
          type="button"
          className="environment-icon"
          aria-label={`Remove ${label}`}
          title="Remove"
          onClick={() => {
            commit(scope, { ...row, name: "", value: "" });
          }}
        >
          <CrossIcon />
        </button>
        {reason && (
          <div className="environment-error" role="alert">
            {reason}
          </div>
        )}
      </div>
    );
  };

  const readShell = async () => {
    setCandidates("reading");
    setError("");
    try {
      const found = await source.readShellEnvironment();
      setCandidates(found);
      setPicked(
        new Set(found.filter((entry) => entry.status === "new").map((entry) => entry.name)),
      );
    } catch (caught) {
      setCandidates(undefined);
      setError(message(caught));
    }
  };

  return (
    <>
      {!selectedScope && (
        <div className="environment-head">
          <h2 ref={headingRef} tabIndex={-1}>
            Environment
          </h2>
          <span className="environment-status" role="status">
            {status}
          </span>
          <span className="environment-grow" />
          <button
            type="button"
            disabled={candidates !== undefined}
            onClick={() => void readShell()}
          >
            Import from login shell
          </button>
        </div>
      )}
      {!selectedScope && onAgents && (
        <p className="appearance-hint">
          Added to every shell and agent Foom starts. Agent-specific variables are under{" "}
          <button type="button" className="link" onClick={onAgents}>
            Agents
          </button>
          . Running sessions keep theirs.
        </p>
      )}
      {selectedScope && (
        <span className="environment-status" role="status">
          {status}
        </span>
      )}
      {candidates === "reading" && <p className="environment-reading">Reading login shell…</p>}
      {candidates !== undefined && candidates !== "reading" && (
        <div className="environment-import" role="group" aria-label="Import from login shell">
          {candidates.map((entry) => (
            <label key={entry.name} className="environment-pick">
              <input
                type="checkbox"
                checked={picked.has(entry.name)}
                onChange={(event) => {
                  const next = new Set(picked);
                  if (event.target.checked) next.add(entry.name);
                  else next.delete(entry.name);
                  setPicked(next);
                }}
              />
              <span>{entry.name}</span>
              <span className="environment-candidate">{entry.display}</span>
              <span className="environment-tag">
                {entry.status === "same"
                  ? "already set"
                  : entry.status === "replaces"
                    ? "replaces yours"
                    : ""}
              </span>
            </label>
          ))}
          {candidates.length === 0 && <p className="environment-reading">Nothing to import</p>}
          <div className="environment-actions">
            <button
              type="button"
              className="primary"
              disabled={picked.size === 0}
              onClick={() => {
                void source.importEnvironment([...picked]).then(
                  (next) => {
                    accept(next, "all");
                    setCandidates(undefined);
                    saved();
                  },
                  (caught: unknown) => {
                    setError(message(caught));
                  },
                );
              }}
            >
              Add selected
            </button>
            <button
              type="button"
              onClick={() => {
                setCandidates(undefined);
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {error && (
        <p className="preflight-error" role="alert">
          {error}
        </p>
      )}
      {(selectedScope ? [selectedScope] : scopes).map((scope) => (
        <section
          key={scope}
          className="environment-scope"
          aria-label={
            selectedScope ? `${label ?? scope} environment` : (label ?? scopeLabel(scope))
          }
        >
          {!selectedScope && (
            <h3>
              {builtinAgent(scope) && <AgentBadge mark={builtinAgent(scope)?.mark ?? ""} />}
              {label ?? scopeLabel(scope)}
            </h3>
          )}
          <div className="environment-rows">
            {rowsFor(lists, scope).map((row, index) => rowView(scope, row, index))}
            {scope === "all" &&
              proxied &&
              !lists.all.some((row) => row.name.trim().toUpperCase() === "NO_PROXY") && (
                <div className="environment-row locked" aria-label="Added by Foom">
                  <span>NO_PROXY</span>
                  <span>{LOOPBACK.join(",")}</span>
                </div>
              )}
            <div className="environment-row blank">
              <div className="environment-name">
                <input
                  value=""
                  placeholder="NAME"
                  aria-label={`New ${label ?? scopeLabel(scope)} variable name`}
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(event) => {
                    const key = nextKey++;
                    setLists((current) =>
                      current
                        ? {
                            ...current,
                            [scope]: [
                              ...rowsFor(current, scope),
                              {
                                key,
                                saved: null,
                                name: event.target.value.replace(/\s/g, ""),
                                value: "",
                                secret: false,
                                dirty: true,
                                error: "",
                              },
                            ],
                          }
                        : current,
                    );
                    requestAnimationFrame(() => {
                      const input = document.querySelector<HTMLInputElement>(
                        `[data-environment-key="${String(key)}"] input`,
                      );
                      input?.focus();
                      input?.setSelectionRange(input.value.length, input.value.length);
                    });
                  }}
                />
              </div>
            </div>
          </div>
        </section>
      ))}
    </>
  );
}
