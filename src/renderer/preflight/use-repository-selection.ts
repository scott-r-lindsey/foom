import { useRepositoriesView, useViewState } from "../data/view-hooks";
import { useEffect, useMemo, useState } from "react";
import type { Repository } from "../../shared/worktrees";
import type { RepositoryUpdate } from "../../shared/setup";
import { useBackgroundErrors } from "../board/error-presentation";
import type { SetupSource } from "./setup-source.d";
import type { CodeSelection, Scanning } from "./repository-picker";
import { defaultSelection } from "./repository-picker";
import { message } from "./message";

const EMPTY_REPOSITORIES: readonly Repository[] = [];
export function useRepositorySelection(
  source: Pick<SetupSource, "repositories" | "scan" | "apply" | "editRepositories" | "views">,
  settingsMode: boolean,
  setError: (error: string | undefined) => void,
) {
  const query = useRepositoriesView(source, () => source.repositories());
  const [repositories, setRepositories] = useViewState(query, EMPTY_REPOSITORIES);
  const [selection, setSelection] = useState<CodeSelection>();
  const code = useMemo(() => {
    if (!settingsMode || !selection) return selection;
    const added = new Set(repositories.map((repo) => repo.path));
    return {
      scan: selection.scan,
      selected: new Set(
        selection.scan.repositories.filter((repo) => added.has(repo.path)).map((repo) => repo.path),
      ),
    };
  }, [repositories, selection, settingsMode]);
  const [codeScanning, setCodeScanning] = useState<Scanning>();
  const [writes, setWrites] = useState(0);
  const { report: reportFailure, clear } = useBackgroundErrors();
  useEffect(() => {
    if (query.isError) reportFailure("setup-repositories", "Unable to load repositories.");
    else if (query.isSuccess) clear("setup-repositories");
  }, [query.isError, query.isSuccess, reportFailure, clear]);
  /** Scans a folder (null picks one) and preselects what it finds. */
  const scanCode = (folder: string | null) => {
    setCodeScanning({ folder, folders: 0, repositories: 0 });
    source
      .scan(crypto.randomUUID(), folder, (progress) => {
        setCodeScanning({ folder, ...progress });
      })
      .then(
        (result) => {
          if (result)
            setSelection({
              scan: result,
              selected: defaultSelection(result),
            });
        },
        (caught: unknown) => {
          setError(message(caught));
        },
      )
      .finally(() => {
        setCodeScanning(undefined);
      });
  };
  const saveSelection = async (write: () => Promise<RepositoryUpdate>) => {
    setWrites((count) => count + 1);
    setError(undefined);
    try {
      const update = await write();
      setRepositories(update.repositories);
      if (update.failures.length) {
        setError(
          update.failures.some(
            (failure) =>
              failure.message === "Git is unavailable. Install Git and recheck on Go / no-go.",
          )
            ? "Git is unavailable. Install Git and recheck on Go / no-go."
            : "Unable to update repositories.",
        );
        return update.failures.every(
          (failure) =>
            failure.message === "Git is unavailable. Install Git and recheck on Go / no-go.",
        );
      }
      return true;
    } catch (caught) {
      setError(message(caught));
      return false;
    } finally {
      setWrites((count) => count - 1);
    }
  };
  const applySelection = (selection: CodeSelection) =>
    saveSelection(() => source.apply([...selection.selected]));
  const selectRepositories = (
    selection: CodeSelection,
    paths: readonly string[],
    registered: boolean,
  ) => {
    if (!settingsMode) setSelection(selection);
    else {
      const edit = source.editRepositories;
      if (edit) void saveSelection(() => edit(paths, registered));
    }
  };

  return {
    repositories,
    code,
    codeScanning,
    applying: writes > 0,
    scanCode,
    applySelection,
    selectRepositories,
  };
}
