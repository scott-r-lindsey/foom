import type { ReadinessReport } from "../../shared/readiness";

const labels = {
  ready: "Ready",
  "not-installed": "Not installed",
  "not-signed-in": "Not signed in",
  reauthenticate: "Re-authenticate to GitLab",
  "native-api-host": "Native HTTPS requires GitLab’s default API endpoint",
  "native-windows": "Native GitLab HTTPS is unavailable on Windows",
  unavailable: "Unable to check",
  unassigned: "PR status is unavailable for this host",
};
export function ForgeReadinessRows({
  report,
  openSettings,
  commands,
  assignments,
}: {
  report: ReadinessReport | undefined;
  openSettings?: () => void;
  commands?: ReadonlyMap<string, string>;
  assignments?: Readonly<Record<string, string>>;
}) {
  return (
    <>
      <p className="preflight-intro">
        Forge readiness may contact the host through your CLI. Native GitLab readiness checks the
        local glab login. Sign-in stays yours.
      </p>
      <ul className="preflight-poll">
        {report?.forges.map(({ host, status }) => (
          <li key={host}>
            <span className="preflight-system">{host}</span>
            <span
              className="preflight-detail"
              data-attention={
                status === "not-installed" ||
                status === "not-signed-in" ||
                status === "reauthenticate" ||
                status === "native-api-host" ||
                status === "native-windows"
              }
            >
              {labels[status]}
              {status === "reauthenticate" &&
                " · Native HTTPS needs a file-backed login. Auto uses glab."}
              {status === "not-signed-in" &&
                (commands?.get(assignments?.[host] ?? "") || assignments?.[host] === "github") && (
                  <>
                    {" "}
                    · Run <code>{commands?.get(assignments?.[host] ?? "") ?? "gh auth login"}</code>
                  </>
                )}
              {openSettings && (
                <>
                  {" "}
                  ·{" "}
                  <button type="button" className="link" onClick={openSettings}>
                    Settings → Forges
                  </button>
                </>
              )}
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}
