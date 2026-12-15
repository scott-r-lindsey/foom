import type { ActionLogApi, ActionLogQuery } from "../../shared/action-log";
import type { Repository } from "../../shared/worktrees";
import { hashKey, QueryClient, useQuery, notifyManager, skipToken } from "@tanstack/react-query";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef } from "react";
import type { Dispatch, SetStateAction } from "react";
import type { DataView, DataViewApi, DataViews, ViewParams } from "../../shared/data-views";

// Main already coalesces publications. Deliver cache notifications in the same turn.
notifyManager.setScheduler((notify) => {
  notify();
});
/** One bridge identity per renderer so mounted consumers share subscriptions. */
export const desktopViews: DataViewApi = {
  subscribeView: (view, params, receive) => window.desktop.subscribeView(view, params, receive),
};
const EMPTY_SOURCE = {};
export interface ViewSource {
  views?: DataViewApi;
}
const owners = new WeakMap<object, number>();
let ownerSequence = 0;
const viewClient = new QueryClient({
  defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: 0 } },
});
const subscriptions = new WeakMap<
  DataViewApi,
  Map<string, { refs: number; off: () => void; refresh: () => void }>
>();
function ownerKey(owner: object): number {
  let id = owners.get(owner);
  if (id === undefined) {
    id = ++ownerSequence;
    owners.set(owner, id);
  }
  return id;
}
/** Keep page snapshots separate until every page describes the same view revision. */
function repositoryPages(api: DataViewApi, client: QueryClient, cachePrefix: number): () => void {
  const pages = new Map<number, { rows: readonly Repository[]; revision: number; next?: number }>();
  const releases = new Map<number, () => void>();
  const cursors = new Map<number, { generation: number; revision: number }>();
  let active = true;
  const key = [cachePrefix, "repositories", {}];
  const request = (offset: number) => {
    if (releases.has(offset)) return;
    let pageActive = true;
    const off = api.subscribeView("repositories", { offset, limit: 100 }, (snapshot) => {
      if (!active || !pageActive) return;
      const previous = cursors.get(offset);
      if (
        previous &&
        (previous.generation !== snapshot.generation || previous.revision >= snapshot.revision)
      )
        return;
      cursors.set(offset, snapshot);
      if (snapshot.error) {
        pages.delete(offset);
        client
          .getQueryCache()
          .find({ queryKey: key, exact: true })
          ?.setState({ status: "error", error: new Error("Unable to load repositories") });
        return;
      }
      pages.set(offset, {
        rows: snapshot.data,
        revision: snapshot.viewRevision ?? snapshot.revision,
        ...(snapshot.nextOffset === undefined ? {} : { next: snapshot.nextOffset }),
      });
      client.setQueryData([cachePrefix, "repositories", { offset, limit: 100 }], snapshot.data);
      if (snapshot.nextOffset !== undefined) request(snapshot.nextOffset);
      else
        for (const [after, release] of releases)
          if (after > offset) {
            release();
            releases.delete(after);
            pages.delete(after);
            cursors.delete(after);
          }
      const rows: Repository[] = [];
      let at: number | undefined = 0;
      while (at !== undefined) {
        const page = pages.get(at);
        if (!page || page.revision !== (snapshot.viewRevision ?? snapshot.revision)) return;
        rows.push(...page.rows);
        at = page.next;
      }
      client.setQueryData(key, rows);
    });
    releases.set(offset, () => {
      pageActive = false;
      off();
    });
  };
  request(0);
  return () => {
    active = false;
    for (const release of releases.values()) release();
  };
}
function retain(
  api: DataViewApi,
  client: QueryClient,
  cachePrefix: number,
  view: DataView,
  params: ViewParams,
): () => void {
  let entries = subscriptions.get(api);
  if (!entries) {
    entries = new Map();
    subscriptions.set(api, entries);
  }
  const key = JSON.stringify([view, params]);
  let entry = entries.get(key);
  if (!entry) {
    let attempt = 0;
    const start = () => {
      const current = ++attempt;
      let generation: number | undefined;
      let revision = -1;
      return view === "repositories" && params.offset === undefined
        ? repositoryPages(api, client, cachePrefix)
        : api.subscribeView(view, params, (snapshot) => {
            if (current !== attempt) return;
            if (generation !== undefined && generation !== snapshot.generation) return;
            if (snapshot.revision <= revision) return;
            generation = snapshot.generation;
            revision = snapshot.revision;
            const queryKey = [cachePrefix, view, params];
            if (snapshot.error)
              client
                .getQueryCache()
                .find({ queryKey, exact: true })
                ?.setState({ status: "error", error: new Error("Unable to load view") });
            else client.setQueryData(queryKey, snapshot.data);
          });
    };
    let off = start();
    const stop = () => {
      ++attempt;
      off();
    };
    entry = {
      refs: 0,
      off: stop,
      refresh: () => {
        stop();
        off = start();
      },
    };
    entries.set(key, entry);
  }
  entry.refs++;
  const retained = entry;
  return () => {
    if (--retained.refs === 0) {
      retained.off();
      entries.delete(key);
    }
  };
}
/** Legacy sample sources use the same cache, with their existing typed readers. */
export function useView<K extends DataView>(
  source: ViewSource | undefined,
  view: K,
  read: (() => Promise<DataViews[K]>) | undefined,
  initial?: DataViews[K],
  params: ViewParams = {},
  active = true,
) {
  const api = source?.views;
  const client = viewClient;
  const cachePrefix = ownerKey(api ?? source ?? EMPTY_SOURCE);
  const activeRef = useRef(true);
  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);
  const { offset, limit, repository, machine } = params;
  const normalized = useMemo(
    () => ({
      ...(offset === undefined ? {} : { offset }),
      ...(limit === undefined ? {} : { limit }),
      ...(repository === undefined ? {} : { repository }),
      ...(machine === undefined ? {} : { machine }),
    }),
    [offset, limit, repository, machine],
  );
  const key = [cachePrefix, view, normalized];
  const query = useQuery(
    {
      queryKey: key,
      notifyOnChangeProps: ["data", "error", "status", "fetchStatus"],
      queryFn: !read
        ? skipToken
        : async ({ signal }) => {
            const value = await read();
            signal.throwIfAborted();
            return value;
          },
      enabled: active && !api && !!read,
      ...(initial === undefined ? {} : { initialData: initial }),
    },
    client,
  );
  useEffect(
    () => (api && active ? retain(api, client, cachePrefix, view, normalized) : undefined),
    [api, client, cachePrefix, view, normalized, active],
  );
  useEffect(
    () => () => {
      const queryKey = [cachePrefix, view, normalized];
      if (client.getQueryCache().find({ queryKey, exact: true })?.getObserversCount() === 0)
        client.removeQueries({ queryKey, exact: true });
    },
    [client, cachePrefix, view, normalized],
  );
  const setData: Dispatch<SetStateAction<DataViews[K] | undefined>> = useCallback(
    (next) => {
      // Write replies acknowledge the command. Only ordered pushes update live truth.
      if (!api && activeRef.current) {
        const queryKey = [cachePrefix, view, normalized];
        void client.cancelQueries({ queryKey, exact: true });
        client.setQueryData(queryKey, next);
      }
    },
    [api, client, cachePrefix, view, normalized],
  );
  const queryRefetch = query.refetch;
  const refetch = useCallback(
    (...args: Parameters<typeof queryRefetch>) => {
      if (!activeRef.current) return Promise.resolve();
      if (api) {
        subscriptions
          .get(api)
          ?.get(JSON.stringify([view, normalized]))
          ?.refresh();
        return Promise.resolve();
      }
      return queryRefetch(...args);
    },
    [api, view, normalized, queryRefetch],
  );
  const getData = useCallback(
    () => client.getQueryData<DataViews[K]>([cachePrefix, view, normalized]),
    [client, cachePrefix, view, normalized],
  );
  return { ...query, setData, refetch, getData };
}
/** Audit notifications invalidate all active filters for this board's private log. */
export function useActionLogView(
  api: ActionLogApi,
  subscribe: (listener: () => void) => () => void,
  params: ActionLogQuery,
) {
  const { query, refresh } = useBoardRead(
    api,
    "action-log",
    params,
    () => api.read(params),
    subscribe,
  );
  const clear = async () => {
    await api.clear();
    // A failed reload must not leave cleared history visible.
    void viewClient.resetQueries({ queryKey: [ownerKey(api), "action-log"] });
  };
  return { query, refresh, clear };
}

// A board may contain private history. Release the last observer's data
// synchronously on unmount, including when switching owners or filters.
function useRelease(key: readonly unknown[]) {
  const queryHash = hashKey(key);
  useEffect(
    () => () => {
      const query = viewClient.getQueryCache().get(queryHash);
      if (query?.getObserversCount() === 0) viewClient.getQueryCache().remove(query);
    },
    [queryHash],
  );
}

/** Synchronous, ordered publications from a board adapter. Subscribe before
 * catching up so a change between render and commit cannot disappear. */
export function useBoardSnapshot<T extends object>(
  source: { subscribe(listener: () => void): () => void },
  read: () => T,
) {
  const key = useMemo(() => [ownerKey(source), "board-structure"], [source]);
  const query = useQuery({ queryKey: key, queryFn: skipToken, initialData: read }, viewClient);
  useRelease(key);
  useLayoutEffect(() => {
    const publish = () => {
      viewClient.setQueryData(key, read());
    };
    const off = source.subscribe(publish);
    publish();
    return off;
  }, [key, source, read]);
  return query.data ?? read();
}

type SourceRead =
  | "code-suggestions"
  | "installable"
  | "gitlab-token-status"
  | "app-menu"
  | "shortcuts"
  | "action-log"
  | "decision-session"
  | "branches"
  | "panel"
  | "threads"
  | "thread"
  | "counts"
  | "questions"
  | "decision-preview"
  | "launch-options";
/** Parameterized source reads use the existing typed capability. Notifications
 * supersede even the first request, including unfinished cursor walks. */
export function useSourceRead<T>(
  owner: object | undefined,
  view: SourceRead,
  params: object,
  read: ((signal: AbortSignal) => Promise<T>) | undefined,
  subscribe?: (listener: () => void) => () => void,
) {
  const prefix = useMemo(() => [ownerKey(owner ?? EMPTY_SOURCE), view], [owner, view]);
  const refresh = useCallback(() => {
    void viewClient.cancelQueries({ queryKey: prefix });
    void viewClient.invalidateQueries({ queryKey: prefix });
  }, [prefix]);
  const enabled = !!read;
  useLayoutEffect(
    () => (enabled ? subscribe?.(refresh) : undefined),
    [enabled, subscribe, refresh],
  );
  const query = useQuery(
    {
      queryKey: [...prefix, params],
      staleTime: 0,
      queryFn: read
        ? async ({ signal }) => {
            const value = await read(signal);
            signal.throwIfAborted();
            return value;
          }
        : skipToken,
    },
    viewClient,
  );
  useRelease([...prefix, params]);
  const publish = (value: T) => {
    const queryKey = [...prefix, params];
    if (!viewClient.getQueryState(queryKey)) return;
    void viewClient.cancelQueries({ queryKey, exact: true });
    viewClient.setQueryData(queryKey, value);
  };
  return { query, refresh, publish };
}
export const useBoardRead = useSourceRead;

/** A pushed value wins over a pending bootstrap read, even on first mount. */
export function usePushedView<T>(
  owner: object | undefined,
  view: "confirmation" | "window-audio" | "window-views" | "approval-count" | "preview-navigation",
  read: (() => Promise<T>) | undefined,
  subscribe: ((listener: (value: T) => void) => () => void) | undefined,
  id?: string,
) {
  const key = useMemo(() => [ownerKey(owner ?? EMPTY_SOURCE), view, id], [owner, view, id]);
  const query = useQuery(
    {
      queryKey: key,
      queryFn: read
        ? async ({ signal }) => {
            const value = await read();
            signal.throwIfAborted();
            return value;
          }
        : skipToken,
    },
    viewClient,
  );
  useRelease(key);
  useEffect(() => {
    let active = true;
    const off = subscribe?.((value) => {
      if (!active) return;
      void viewClient.cancelQueries({ queryKey: key });
      viewClient.setQueryData(key, value);
    });
    return () => {
      active = false;
      off?.();
    };
  }, [key, subscribe]);
  return query.data;
}

export const useSettingsView = (
  source: ViewSource | undefined,
  read?: () => Promise<DataViews["settings"]>,
  initial?: DataViews["settings"],
) => useView(source, "settings", read, initial);
/** Desktop readers share the ordered settings subscription. Sample readers
 * deliver snapshots through the same cache and may supply command replies. */
export function useBoardSettings(
  source:
    | (ViewSource & {
        state(): Promise<DataViews["settings"]>;
        subscribe(listener: (value: DataViews["settings"]) => void): () => void;
      })
    | undefined,
  onPublication?: (settings: DataViews["settings"]["settings"]) => void,
) {
  const query = useSettingsView(source, source?.state.bind(source));
  const published = useEffectEvent(() => {
    const current = query.getData();
    if (current) onPublication?.(current.settings);
  });
  const api = source?.views;
  const observe = !!onPublication;
  useEffect(() => {
    if (!api || !observe) return;
    // A successful recovery can publish identical data. Structural sharing
    // deliberately hides that event from effects keyed by data identity.
    const key = hashKey([ownerKey(api), "settings", {}]);
    return viewClient.getQueryCache().subscribe((event) => {
      if (
        event.type === "updated" &&
        event.query.queryHash === key &&
        event.action.type === "success"
      )
        published();
    });
  }, [api, observe]);
  const { setData } = query;
  useEffect(
    () => (source && !source.views ? source.subscribe(setData) : undefined),
    [source, setData],
  );
  return query;
}
export const useHostsView = (
  source: ViewSource | undefined,
  read: () => Promise<DataViews["hosts"]>,
) => useView(source, "hosts", read);
export const useAgentsView = (
  source: ViewSource | undefined,
  read?: () => Promise<DataViews["agents"]>,
) => useView(source, "agents", read, undefined, { machine: "local" });
export const useRepositoriesView = (
  source: ViewSource | undefined,
  read?: () => Promise<DataViews["repositories"]>,
) => useView(source, "repositories", read);
export const useWorktreesView = (
  source: ViewSource | undefined,
  repository: string,
  read: () => Promise<DataViews["worktrees"]>,
) => useView(source, "worktrees", read, undefined, { repository });
export const useSessionsView = (
  source: ViewSource | undefined,
  read: () => Promise<DataViews["sessions"]>,
) => useView(source, "sessions", read);
export const useEnvironmentView = (
  source: ViewSource | undefined,
  read: () => Promise<DataViews["environment"]>,
) => useView(source, "environment", read);
export const useConfigView = (
  source: ViewSource | undefined,
  read?: () => Promise<DataViews["config"]>,
) => useView(source, "config", read);

function updater<T>(next: SetStateAction<T>): next is (previous: T) => T {
  return typeof next === "function";
}
/** Compatibility for existing command handlers; live replies never overwrite pushed data. */
export function useViewState<T>(
  query: { data: T | undefined; setData: Dispatch<SetStateAction<T | undefined>> },
  fallback: T,
): [T, Dispatch<SetStateAction<T>>] {
  const setData = query.setData;
  const update: Dispatch<SetStateAction<T>> = useCallback(
    (next) => {
      setData((previous) => (updater(next) ? next(previous ?? fallback) : next));
    },
    [setData, fallback],
  );
  return [query.data ?? fallback, update];
}

export const useFontsView = (
  source: ViewSource | undefined,
  read: () => Promise<DataViews["fonts"]>,
) => useView(source, "fonts", read);
export const useSoundsView = (
  source: ViewSource | undefined,
  read: () => Promise<DataViews["sounds"]>,
) => useView(source, "sounds", read);
export const useReadinessView = (
  source: ViewSource | undefined,
  read: () => Promise<DataViews["readiness"]>,
  active: boolean,
) => useView(source, "readiness", read, undefined, {}, active);

export const useMachineAgentsView = (
  source: ViewSource | undefined,
  machine: string,
  active: boolean,
) =>
  useView(
    source,
    "agents",
    () => Promise.reject(new Error("Unavailable")),
    undefined,
    { machine },
    active,
  );
