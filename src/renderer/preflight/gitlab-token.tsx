import { useEffect, useState } from "react";
import type {
  GitLabTokenApi,
  GitLabTokenOutcome,
  GitLabTokenState,
} from "../../shared/forge-gitlab";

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
  const [state, setState] = useState<GitLabTokenState>();
  const [attempt, setAttempt] = useState(0);
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    let current = true;
    void api.gitLabTokenState(host).then(
      (next) => {
        if (current) {
          setState(next);
          if (next.rejected) setMessage((previous) => (previous === "Token saved" ? "" : previous));
        }
      },
      () => {
        if (current) setMessage("Unable to read token status");
      },
    );
    return () => {
      current = false;
    };
  }, [api, host, refresh]);

  if (!state) return <span role="status">{message}</span>;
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
      <span role="status">{message || (state.rejected ? "Token rejected" : "")}</span>
    </>
  );
}
