import { useConfigView } from "../data/view-hooks";
import { ActionError, useBackgroundErrors } from "../error-presentation";
import { errorMessage } from "../../shared/application-errors";
import { useEffect, useState } from "react";
import { ConfigDecision } from "../config-decision";
import type { SetupSource } from "./setup-source.d";

type ConfigSource = NonNullable<SetupSource["config"]>;

/** Settings → Foom config: the folder, and only what needs the user now. */
export function ConfigControls({ config }: { config: ConfigSource }) {
  const { report, clear } = useBackgroundErrors();
  const query = useConfigView(config, () => config.status());
  const status = query.data;
  const setStatus = query.setData;
  const pending = status?.pending;
  const [error, setError] = useState("");

  useEffect(() => {
    if (config.views) return;
    const unsubscribe = config.subscribe((status) => {
      setStatus(status);
      clear("config-status");
    });
    return () => {
      unsubscribe();
    };
  }, [config, clear, report, setStatus]);
  useEffect(() => {
    if (query.isError) report("config-status", "Foom config is unavailable.");
    else if (query.isSuccess) clear("config-status");
  }, [query.isError, query.isSuccess, report, clear]);
  const openFolder = () => {
    setError("");
    void config.openFolder().catch((reason: unknown) => {
      setError(errorMessage(reason, "Unable to update Foom config."));
    });
  };
  return (
    <div className="config-controls">
      <div className="config-folder">
        <code>{status?.folder ?? "~/.foom/config"}</code>
        <button type="button" onClick={openFolder}>
          Open folder
        </button>
      </div>
      {status?.notice && (
        <p className="config-note" role="status">
          {status.notice}
        </p>
      )}
      {status?.error && <p className="config-note">{status.error}</p>}
      {pending && <ConfigDecision pending={pending} decide={config.decide} onDecided={setStatus} />}
      {status?.rejected.length ? (
        <ul className="config-changes" aria-label="Rejected files">
          {status.rejected.map((entry) => (
            <li key={entry.fileId ?? entry.file} className="config-change">
              <span className="config-change-text">
                {entry.file}
                <small>{entry.reason}</small>
              </span>
              <span className="config-status">
                <span className="config-light" aria-hidden="true" />
                Rejected
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {error && (
        <ActionError
          message={error}
          close={() => {
            setError("");
          }}
        />
      )}
    </div>
  );
}
