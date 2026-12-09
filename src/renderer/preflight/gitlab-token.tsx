import { useEffect, useState } from "react";
import type { GitLabTokenApi, GitLabTokenState } from "../../shared/forge-gitlab";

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
          onSubmit={(event) => {
            event.preventDefault();
            const input = event.currentTarget.elements.namedItem("token");
            if (!(input instanceof HTMLInputElement)) return;
            const token = input.value;
            input.value = "";
            setPending(true);
            setMessage("");
            void api
              .saveGitLabToken(host, token)
              .then(
                (outcome) => {
                  if (outcome === "success") {
                    setState({ present: true, rejected: false });
                    setEditing(false);
                    setMessage("Token saved");
                  } else {
                    setMessage(
                      {
                        invalid: "Invalid token",
                        "insufficient-scope": "Use a token with only the read_api scope",
                        "storage-unavailable": "Secure token storage unavailable",
                      }[outcome],
                    );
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
            type="password"
            name="token"
            aria-label={`GitLab read_api token for ${host}`}
            autoComplete="off"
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
