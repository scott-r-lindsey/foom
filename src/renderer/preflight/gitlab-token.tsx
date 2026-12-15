import { useSourceRead } from "../data/view-hooks";
import { useEffect, useRef, useState } from "react";
import type { GitLabTokenApi, GitLabTokenOutcome } from "../../shared/forge-gitlab";

const outcomes: Record<Exclude<GitLabTokenOutcome, "success">, string> = {
  invalid: "Invalid token",
  "host-validation-failed": "Couldn't validate token on this host",
  "token-rejected": "Token rejected",
  "insufficient-scope": "Use a token with only the read_api scope",
  "access-denied": "Access denied by server",
  unreachable: "Couldn’t reach host",
  "server-error": "Server error, try again",
  "storage-unavailable": "Secure token storage unavailable",
};

export function GitLabToken({
  host,
  api,
  refresh,
  disabled,
}: {
  host: string;
  api: GitLabTokenApi;
  refresh: unknown;
  disabled: boolean;
}) {
  const {
    query,
    refresh: recheck,
    publish: setState,
  } = useSourceRead(api, "gitlab-token-status", { host }, () => api.gitLabTokenState(host));
  const state = query.data;
  const previousRef = useRef(refresh);
  const [attempt, setAttempt] = useState(0);
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    if (previousRef.current !== refresh) {
      previousRef.current = refresh;
      recheck();
    }
  }, [refresh, recheck]);
  const status = query.isError
    ? "Unable to read token status"
    : state?.rejected && (!message || message === "Token saved")
      ? "Token rejected"
      : message;
  if (!state) return <span role="status">{status}</span>;
  return (
    <>
      {editing ? (
        <form
          className="agent-inline"
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault();
            const input = event.currentTarget.elements.namedItem("token");
            if (!(input instanceof HTMLInputElement)) return;
            let saving: Promise<GitLabTokenOutcome>;
            try {
              saving = api.saveGitLabToken(host, input.value);
            } catch {
              setMessage("Unable to save token");
              return;
            } finally {
              input.value = "";
              // Replacing the field also discards Chromium's edit/undo history.
              setAttempt(attempt + 1);
            }
            setPending(true);
            setMessage("");
            void saving
              .then(
                (outcome) => {
                  if (outcome === "success") {
                    setState({ present: true, rejected: false });
                    setEditing(false);
                    setMessage("Token saved");
                  } else {
                    setMessage(outcomes[outcome]);
                  }
                },
                () => {
                  setMessage("Unable to save token");
                },
              )
              .finally(() => {
                setPending(false);
              });
          }}
        >
          <input
            key={attempt}
            type="password"
            name="token"
            aria-label={`GitLab read_api token for ${host}`}
            autoComplete="off"
            spellCheck={false}
            maxLength={255}
            required
            disabled={disabled || pending}
          />
          <button type="submit" disabled={disabled || pending}>
            Save token
          </button>
          <button
            type="button"
            disabled={pending}
            onClick={() => {
              setEditing(false);
              setMessage("");
            }}
          >
            Cancel
          </button>
        </form>
      ) : (
        <>
          <button
            type="button"
            disabled={disabled || pending}
            onClick={() => {
              setEditing(true);
              setMessage("");
            }}
          >
            {state.present ? "Replace token" : "Add token"}
          </button>
          {state.present && (
            <button
              type="button"
              disabled={disabled || pending}
              onClick={() => {
                setPending(true);
                setMessage("");
                void api
                  .removeGitLabToken(host)
                  .then(
                    () => {
                      setState({ present: false, rejected: false });
                      setMessage("Token removed");
                    },
                    () => {
                      setMessage("Unable to remove token");
                    },
                  )
                  .finally(() => {
                    setPending(false);
                  });
              }}
            >
              Remove token
            </button>
          )}
        </>
      )}
      <span role="status">{status}</span>
    </>
  );
}
