import { useEffect, useState } from "react";
import type { SetupState } from "../../shared/setup";
import type { UpdateNotice, UpdateState } from "../../shared/updates";
import type { SetupSource } from "../preflight/setup-source.d";

export function UpdateNotices({
  source,
}: {
  source: Pick<SetupSource, "state" | "subscribe" | "restartToUpdate" | "dismissUpdateNotice">;
}) {
  const [updates, setUpdates] = useState<UpdateState>();
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    let notified = false;
    const receive = (state: SetupState) => {
      notified = true;
      setUpdates(state.updates);
    };
    const unsubscribe = source.subscribe(receive);
    void source.state().then(
      (state) => {
        if (current && !notified) receive(state);
      },
      () => {},
    );
    return () => {
      current = false;
      unsubscribe();
    };
  }, [source]);

  if (!updates?.installedVersion && !(updates?.status === "downloaded" && updates.readyNotice))
    return null;

  const dismiss = (notice: UpdateNotice) => {
    setError("");
    void source.dismissUpdateNotice?.(notice).catch(() => {
      setError("Could not dismiss the update notice.");
    });
  };
  return (
    <div className="board-update-notices">
      {updates.installedVersion && (
        <div className="board-update-notice">
          <span role="status">Updated to {updates.installedVersion}</span>
          <button
            type="button"
            aria-label="Dismiss installed update notice"
            onClick={() => {
              dismiss("installed");
            }}
          >
            Dismiss
          </button>
        </div>
      )}
      {updates.status === "downloaded" && updates.readyNotice && (
        <div className="board-update-notice">
          <strong role="status">Update ready</strong>
          <button
            type="button"
            onClick={() => {
              setError("");
              void source.restartToUpdate?.().catch(() => {
                setError("Could not restart Foom.");
              });
            }}
          >
            Restart to update · {updates.runningAgents} running{" "}
            {updates.runningAgents === 1 ? "agent" : "agents"}
          </button>
          <button
            type="button"
            aria-label="Dismiss update ready prompt"
            onClick={() => {
              dismiss("ready");
            }}
          >
            Dismiss
          </button>
        </div>
      )}
      {error && <div role="alert">{error}</div>}
    </div>
  );
}
