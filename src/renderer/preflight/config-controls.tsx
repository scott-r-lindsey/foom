import { useConfigView } from "../data/view-hooks";
import { ActionError, useBackgroundErrors } from "../board/error-presentation";
import { errorMessage } from "../../shared/application-errors";
import { useEffect, useState } from "react";
import type { ConfigPending, ConfigStatus } from "../../shared/foom-config";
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

/** Both approval surfaces use the same main-owned decision and digest. */
export function ConfigDecision({
  pending,
  decide,
  onDecided,
}: {
  pending: ConfigPending;
  onDecided?: (status: ConfigStatus) => void;
  decide: (decision: "allow" | "keep", id: string) => Promise<ConfigStatus>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = (decision: "allow" | "keep") => {
    setBusy(true);
    setError("");
    void decide(decision, pending.id)
      .then(onDecided)
      .catch((reason: unknown) => {
        setError(errorMessage(reason, "Unable to update Foom config."));
      })
      .finally(() => {
        setBusy(false);
      });
  };
  return (
    <section className="config-pending" aria-label="Change waiting for approval">
      <div>
        <h3>An agent wants to {pending.action}</h3>
        <small>
          {pending.file} · {pending.detail}
        </small>
      </div>
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          run("allow");
        }}
      >
        Allow
      </button>
      <button
        type="button"
        className="primary"
        disabled={busy}
        onClick={() => {
          run("keep");
        }}
      >
        Keep it on
      </button>
      {error && (
        <ActionError
          message={error}
          close={() => {
            setError("");
          }}
        />
      )}
    </section>
  );
}
