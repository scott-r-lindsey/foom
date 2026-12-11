import { useState } from "react";
import type { ConfigPending, ConfigStatus } from "../shared/foom-config";
import { errorMessage } from "../shared/application-errors";
import { ActionError } from "./error-presentation";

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
