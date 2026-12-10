import type { ConfigStatus } from "../../shared/foom-config";
import { useConfigView } from "../data/view-hooks";
import { PluginSourceIcon } from "./plugin-source-icon";
import { ForgeReadinessRows } from "./forge-readiness";
import type { useReadiness } from "./use-readiness";
import { ActionError, useBackgroundErrors } from "../board/error-presentation";
import { useEffect, useState } from "react";
import type { Settings, SettingsPatch } from "../../shared/setup";
import type { StepHeading } from "./preflight-step.d";
import type { SetupSource } from "./setup-source.d";
import { AgentBadge } from "../board/agent-badge";
import { GitLabToken } from "./gitlab-token";
import { message } from "./message";

export function ForgesSettings({
  headingRef,
  settings,
  source,
  save,
  readiness,
}: StepHeading & {
  readiness?: ReturnType<typeof useReadiness>;
  settings: Settings;
  source: SetupSource;
  save: (patch: SettingsPatch) => Promise<void>;
}) {
  const { report: reportFailure, clear } = useBackgroundErrors();
  const query = useConfigView(
    source.config,
    () => source.config?.status() ?? Promise.reject(new Error("Unavailable")),
  );
  const catalog = query.data;
  const setCatalog = query.setData;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [hosts, setHosts] = useState<ReadonlyMap<string, string>>(() => new Map());
  useEffect(() => {
    if (source.config?.views) return;
    const config = source.config;
    if (!config) return;
    let active = true;
    const receive = (next: ConfigStatus) => {
      if (active) {
        setCatalog(next);
        clear("forge-catalog");
      }
    };
    const dispose = config.subscribe(receive);
    return () => {
      active = false;
      dispose();
    };
  }, [source, clear, reportFailure, setCatalog]);
  useEffect(() => {
    if (query.isError) reportFailure("forge-catalog", "Unable to load forge settings.");
    else if (query.isSuccess) clear("forge-catalog");
  }, [query.isError, query.isSuccess, reportFailure, clear]);
  const persist = async (patch: SettingsPatch) => {
    setBusy(true);
    setError("");
    try {
      await save(patch);
    } catch (caught) {
      setError(message(caught));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="agents-page">
      <header className="agents-head">
        <h2 ref={headingRef} tabIndex={-1}>
          Forges
        </h2>
      </header>
      {readiness && (
        <>
          <ForgeReadinessRows
            report={readiness.report}
            commands={readiness.commands}
            assignments={settings.forgeHosts}
          />
          {readiness.error && <p>Unable to check readiness. Recheck to try again.</p>}
          <button type="button" disabled={readiness.busy} onClick={readiness.recheck}>
            Recheck
          </button>
        </>
      )}
      {error && (
        <ActionError
          message={error}
          close={() => {
            setError("");
          }}
        />
      )}
      <div className="agent-cards">
        {(catalog?.forgePlugins ?? []).map((forge) => {
          const enabled = settings.forges[forge.id] === true;
          const transportKey = forge.id === "gitlab" ? "gitlabTransports" : "githubTransports";
          const assigned = forge.reason
            ? []
            : Object.entries(settings.forgeHosts).filter(([, id]) => id === forge.id);
          return (
            <section key={forge.file ?? forge.id} className="agent-card" aria-label={forge.name}>
              <div className="agent-card-head">
                <AgentBadge mark={forge.badge} />
                <h3>{forge.name}</h3>
                <span className="agent-version">
                  {forge.reason ? "Rejected" : enabled ? "Readiness by host" : "Turned off"}
                </span>
                <div className="agent-card-controls">
                  {forge.file && <PluginSourceIcon file={forge.file} />}
                  <label className="agent-toggle">
                    <input
                      type="checkbox"
                      role="switch"
                      aria-label={forge.name}
                      checked={!forge.reason && enabled}
                      disabled={busy || Boolean(forge.reason)}
                      onChange={(event) => {
                        void persist({
                          forges: { ...settings.forges, [forge.id]: event.target.checked },
                        });
                      }}
                    />
                    {!forge.reason && enabled ? "On" : "Off"}
                  </label>
                </div>
                <code className="agent-path">{forge.executables.join(", ")}</code>
              </div>
              {forge.reason && (
                <p className="preflight-error">
                  <span>Rejected · launch blocked</span> · <span>{forge.reason}</span>
                </p>
              )}
              <div className="agent-setting">
                <span className="agent-label">Hosts</span>
                <div>
                  {assigned.map(([host]) => (
                    <div className="agent-inline" key={host}>
                      <code>{host}</code>
                      {(forge.id === "github" || forge.id === "gitlab") && !forge.file && (
                        <select
                          aria-label={`${forge.name} transport for ${host}`}
                          value={settings[transportKey][host] ?? "auto"}
                          disabled={busy || !enabled}
                          onChange={(event) => {
                            const mode = event.target.value;
                            if (mode === "auto" || mode === "native" || mode === "cli")
                              void persist({
                                [transportKey]: { ...settings[transportKey], [host]: mode },
                              });
                          }}
                        >
                          <option value="auto">Auto</option>
                          <option value="native">Native HTTPS</option>
                          <option value="cli">{forge.name} CLI</option>
                        </select>
                      )}
                      {forge.id === "gitlab" && !forge.file && source.gitLabTokens && (
                        <GitLabToken
                          host={host}
                          api={source.gitLabTokens}
                          refresh={readiness?.report}
                          disabled={busy}
                        />
                      )}
                      <button
                        type="button"
                        disabled={busy}
                        aria-label={`Remove ${host}`}
                        onClick={() => {
                          void persist({
                            forgeHosts: Object.fromEntries(
                              Object.entries(settings.forgeHosts).filter(([key]) => key !== host),
                            ),
                          });
                        }}
                      >
                        Remove
                      </button>
                    </div>
                  ))}
                  <form
                    className="agent-inline"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void persist({
                        forgeHosts: {
                          ...settings.forgeHosts,
                          [hosts.get(forge.id) ?? ""]: forge.id,
                        },
                      });
                    }}
                  >
                    <input
                      aria-label={`${forge.name} hostname`}
                      placeholder="git.example.org"
                      value={hosts.get(forge.id) ?? ""}
                      disabled={busy || !enabled || Boolean(forge.reason)}
                      onChange={(event) => {
                        setHosts(new Map(hosts).set(forge.id, event.target.value));
                      }}
                    />
                    <button type="submit" disabled={busy || !enabled || Boolean(forge.reason)}>
                      Assign host
                    </button>
                  </form>
                </div>
              </div>
            </section>
          );
        })}
        {Object.entries(settings.forgeHosts)
          .filter(
            ([, id]) =>
              !(catalog?.forgePlugins ?? []).some((forge) => forge.id === id && !forge.reason),
          )
          .map(([host, id]) => (
            <div className="agent-inline" key={host}>
              <code>{host}</code>
              <span>{id} · Unavailable</span>
              <button
                type="button"
                disabled={busy}
                aria-label={`Remove ${host}`}
                onClick={() => {
                  void persist({
                    forgeHosts: Object.fromEntries(
                      Object.entries(settings.forgeHosts).filter(([key]) => key !== host),
                    ),
                  });
                }}
              >
                Remove
              </button>
            </div>
          ))}
      </div>
    </div>
  );
}
