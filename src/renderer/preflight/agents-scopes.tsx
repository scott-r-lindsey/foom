import {
  agentPermissionLabels,
  agentPermissionLevel,
} from "../../shared/agent-permission-arguments";
import type { AgentPermissionLevel } from "../../shared/agent-permissions";
import { message } from "./message";
import { useHostsView, useConfigView, useMachineAgentsView } from "../data/view-hooks";
import { AgentStatus } from "./agent-status";
import { AgentReload } from "./agent-reload";
import { useCallback, useEffect, useRef, useState } from "react";
import { HostTerminal } from "./host-terminal";
import type { ComponentProps } from "react";
import type { HostRow, HostsAction } from "../../shared/registered-hosts.d";
import { hostDisplayName, recipeFailureMessage } from "../../shared/registered-hosts";
import { builtinAgent } from "../../shared/providers/catalog";
import { AgentBadge } from "../board/agent-badge";
import { ActionError } from "../error-presentation";
import { AgentsStep } from "./agents-step";
import { AgentArguments } from "./agent-default-arguments";
import type { SetupSource } from "./setup-source.d";
import { agentChoices } from "./preflight";

function remoteAgent(host: HostRow, id: string) {
  const result = host.result ?? host.observation?.preflight.result;
  const cached = host.observation?.lastAgents?.result;
  const facts = result?.ok ? result.facts : cached?.ok ? cached.facts : undefined;
  return facts?.agents.find((agent) => agent.id === id);
}
function offline(host: HostRow) {
  const result = host.result ?? host.observation?.preflight.result;
  return result?.ok === false;
}
function status(agent: ReturnType<typeof remoteAgent>) {
  if (!agent) return "Not checked";
  if (agent.state === "missing") return "Not found";
  if (agent.state !== "ready") return "Unable to check";
  return agent.signIn === "signed-out"
    ? "Signed out"
    : agent.signIn === "signed-in"
      ? "Ready"
      : "Ready · sign-in unknown";
}
function useRecipeCompletions(
  api: SetupSource["hosts"],
  setHosts: ReturnType<typeof useHostsView>["setData"],
  setError: (message: string) => void,
) {
  const observedRef = useRef(new Set<string>());
  const [completions, setCompletions] = useState<ReadonlyMap<string, "checking" | number>>(
    () => new Map(),
  );
  const recipeFinished = useCallback(
    (id: string) => {
      // The terminal and the independent observer can see the same exit.
      if (observedRef.current.has(id)) return;
      observedRef.current.add(id);
      const record = (revision: "checking" | number) => {
        setCompletions((previous) => new Map(previous).set(id, revision));
      };
      record("checking");
      void api?.({ action: "list" }).then(
        (next) => {
          setHosts(next);
          record(next.viewRevision ?? 0);
        },
        () => {
          record(0);
          setError("Unable to load hosts");
        },
      );
    },
    [api, setHosts, setError],
  );
  return { completions, recipeFinished };
}

// Card visibility must not determine whether an exited recipe releases its machine.
function RecipeObserver({
  id,
  terminal,
  finished,
}: {
  id: string;
  terminal: NonNullable<SetupSource["hostTerminal"]>;
  finished: (id: string) => void;
}) {
  useEffect(
    () =>
      terminal.observe(id, (exit) => {
        if (exit.exited) finished(id);
      }),
    [id, terminal, finished],
  );
  return null;
}

/** Scope changes read observations only; all remote work belongs to explicit actions. */
export function AgentsScopes(
  props: ComponentProps<typeof AgentsStep> & {
    scope: string;
    savePermission: (
      scope: string,
      agent: string,
      level: AgentPermissionLevel | null,
    ) => Promise<void>;
    selectScope: (scope: string) => void;
  },
) {
  const { scope: requestedScope, selectScope, headingRef, savePermission, ...cardProps } = props;
  const { state, report, source, scanning, scan, save, saveArguments } = cardProps;
  const [lastMachine, setLastMachine] = useState("local");
  const api = source?.hosts;
  const hostsQuery = useHostsView(
    source,
    () => api?.({ action: "list" }) ?? Promise.resolve({ hosts: [], locations: [] }),
  );
  const hostsReady = !api || hostsQuery.isSuccess;
  const hosts = hostsQuery.data?.hosts ?? [];
  const scope =
    requestedScope === "global" ||
    requestedScope === "local" ||
    hostsQuery.isPending ||
    hosts.some((entry) => `host:${entry.host}` === requestedScope)
      ? requestedScope
      : "local";
  useEffect(() => {
    if (scope !== requestedScope) selectScope(scope);
  }, [scope, requestedScope, selectScope]);
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const [error, setError] = useState("");
  const [localRevision, setLocalRevision] = useState(0);
  const { completions, recipeFinished } = useRecipeCompletions(api, hostsQuery.setData, setError);
  const configQuery = useConfigView(
    source?.config,
    () => source?.config?.status() ?? Promise.reject(new Error("Unavailable")),
  );
  const config = configQuery.data;
  const setConfig = configQuery.setData;
  useEffect(() => {
    if (!source?.config || source.views) return;
    let active = true;
    const off = source.config.subscribe((next) => {
      if (active) {
        setConfig(next);
        void scan(true);
      }
    });
    return () => {
      active = false;
      off();
    };
  }, [source, scan, setConfig]);
  const displayError =
    error ||
    (hostsQuery.isError
      ? "Unable to load hosts"
      : configQuery.isError
        ? "Unable to load agent settings"
        : "");
  const act = async (request: HostsAction | readonly HostsAction[], key: string) => {
    if (!hostsReady) return;
    setPending((previous) => new Set(previous).add(key));
    setError("");
    try {
      for (const action of "action" in request ? [request] : request) {
        const next = await api?.(action);
        if (next) {
          if (next.preflightSaveFailed) {
            setError("Unable to check agent settings");
            return;
          }
          if (!source?.views && !next.recipeFailure) hostsQuery.setData(next);
          if (next.recipeFailure) setError(recipeFailureMessage(next.recipeFailure));
        }
      }
    } catch {
      setError("Unable to check agent settings");
    } finally {
      setPending((previous) => {
        const next = new Set(previous);
        next.delete(key);
        return next;
      });
    }
  };
  const choices = [
    ...agentChoices(report),
    ...(config?.agentPlugins ?? []).filter(
      (plugin) =>
        !builtinAgent(plugin.id) && !agentChoices(report).some((agent) => agent.id === plugin.id),
    ),
  ].sort((left, right) => left.name.localeCompare(right.name));
  const permission = (id: string, name: string, supported?: readonly AgentPermissionLevel[]) => {
    const value = state.settings.agentPermissions?.[scope]?.[id]?.level ?? "";
    if (!supported?.length && !value) return null;
    const unavailable = value !== "" && !supported?.includes(value);
    const global = state.settings.agentPermissions?.["global"]?.[id]?.level;
    const key = `permission:${scope}:${id}`;
    const note = unavailable
      ? "The agent no longer declares this level. Reset the selection to launch again."
      : (value || global) === "workspace"
        ? "Git fetch and commit are blocked in Workspace. Managed agent policy may limit this setting."
        : "Managed agent policy may limit this setting.";
    return (
      <label className="agent-permission">
        <span className="agent-label">Permission level</span>
        <select
          aria-label={`${name} permission level`}
          aria-description={note}
          title={note}
          value={value}
          disabled={pending.has(key) || (scope.startsWith("host:") && !hostsReady)}
          onChange={(event) => {
            const level = event.currentTarget.value;
            if (level !== "" && !agentPermissionLevel(level)) return;
            setPending((previous) => new Set(previous).add(key));
            setError("");
            void savePermission(scope, id, level || null)
              .catch((error: unknown) => {
                setError(message(error));
              })
              .finally(() => {
                setPending((previous) => {
                  const next = new Set(previous);
                  next.delete(key);
                  return next;
                });
              });
          }}
        >
          <option value="">
            {scope === "global"
              ? "Agent default"
              : `Use Global · ${global ? agentPermissionLabels[global] : "Agent default"}`}
          </option>
          {unavailable && (
            <option value={value} disabled>
              {agentPermissionLabels[value]} (unavailable)
            </option>
          )}
          {supported?.map((level) => (
            <option
              key={level}
              value={level}
              title={level === "workspace" ? "Git fetch and commit are blocked" : undefined}
            >
              {agentPermissionLabels[level]}
            </option>
          ))}
        </select>
      </label>
    );
  };
  const machines: { id: string; name: string; host?: HostRow }[] = [
    { id: "local", name: "This computer" },
    ...hosts.map((host) => ({ id: `host:${host.host}`, name: hostDisplayName(host), host })),
  ];
  const machineQuery = useMachineAgentsView(
    source,
    scope,
    !!source?.views && scope.startsWith("host:") && hostsReady,
  );
  const selected = hosts.some((host) => `host:${host.host}` === scope)
    ? (machineQuery.data?.machine?.hosts[0] ?? hosts.find((host) => `host:${host.host}` === scope))
    : undefined;
  const sessions = source?.installs?.sessions();
  const installId = selected && sessions?.get(selected.host);
  const installAction = installId ? source?.installs?.hostActions?.().get(installId) : undefined;
  const completion = installId && completions.get(installId);
  // A live list reply acknowledges the refresh. Only the matching machine
  // publication (or a newer one) can decide if the agent was found.
  const agentInstall =
    installAction?.action === "recipe" &&
    installAction.operation === "install" &&
    installAction.tool !== "git";
  const checking =
    completion === "checking" ||
    (agentInstall &&
      !!source?.views &&
      typeof completion === "number" &&
      (machineQuery.data?.machine?.viewRevision ?? 0) < completion);
  const running = !!installId && (completion === undefined || checking);
  const inlineAction =
    installAction?.action === "recipe" &&
    (installAction.operation === "install-plugin" ||
      (installAction.operation === "sign-in" && installAction.tool !== "gh"))
      ? installAction
      : undefined;
  const inlineTerminal = inlineAction && installId && source?.hostTerminal && (
    <HostTerminal
      key={installId}
      id={installId}
      source={source.hostTerminal}
      finished={recipeFinished}
      label={
        inlineAction.operation === "install-plugin"
          ? "Antigravity plugin terminal"
          : "Agent sign-in terminal"
      }
      activeLabel={
        inlineAction.operation === "install-plugin"
          ? `Installing Antigravity plugin · ${hostDisplayName(selected)}`
          : "Signing in…"
      }
      collapseOnExit
    />
  );
  const reloadHost = (host: HostRow) => {
    void act({ action: "preflight", host: host.host, codeFolder: host.codeFolder }, host.host);
  };
  const reloadLocal = () => {
    setLocalRevision((revision) => revision + 1);
    void scan(true);
  };
  return (
    <div className="agents-page agents-scoped">
      {hosts.map(({ host }) => {
        const id = sessions?.get(host);
        return id && source?.hostTerminal && !completions.has(id) ? (
          <RecipeObserver
            key={id}
            id={id}
            terminal={source.hostTerminal}
            finished={recipeFinished}
          />
        ) : null;
      })}
      <header className="agents-head">
        <h2 ref={headingRef} tabIndex={-1}>
          Agents
        </h2>
        {scope === "global" && (
          <label>
            <input
              type="checkbox"
              checked={state.settings.hooks}
              onChange={(event) => {
                save({ hooks: event.target.checked });
              }}
            />{" "}
            Attach hooks
          </label>
        )}
      </header>
      <div className="agent-scopes" role="tablist" aria-label="Agents scope">
        {[
          { id: "global", name: "Global" },
          { id: "machines", name: "Machines" },
        ].map((view) => (
          <button
            type="button"
            role="tab"
            key={view.id}
            tabIndex={(view.id === "global") === (scope === "global") ? 0 : -1}
            onKeyDown={(event) => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              event.preventDefault();
              const target = event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(
                'button[aria-selected="false"]',
              );
              target?.click();
              target?.focus();
            }}
            aria-selected={view.id === "global" ? scope === "global" : scope !== "global"}
            onClick={() => {
              if (view.id === "global") {
                if (scope !== "global") setLastMachine(scope);
                selectScope("global");
              } else if (scope === "global") selectScope(lastMachine);
            }}
          >
            {view.name}
          </button>
        ))}
      </div>
      {displayError && (
        <ActionError
          message={displayError}
          close={() => {
            setError("");
          }}
        />
      )}
      <div className="agents-panel">
        {scope === "global" ? (
          <>
            <div className="agent-global-head">
              <span>Agent</span>
              <span>Default arguments</span>
            </div>
            <div className="agent-global-list">
              {choices.map((choice) => {
                const plugin = config?.agentPlugins?.find((entry) => entry.id === choice.id);
                const agent = report?.agents.find((entry) => entry.id === choice.id);
                const file = plugin?.file ?? agent?.source;
                return (
                  <div
                    className={`agent-global-row${state.settings.agents[choice.id] !== true ? " agent-off" : ""}`}
                    key={choice.id}
                  >
                    <label className="agent-global-identity">
                      <input
                        type="checkbox"
                        aria-label={`Enable ${choice.name}`}
                        checked={state.settings.agents[choice.id] === true}
                        onChange={(event) => {
                          save({
                            agents: { ...state.settings.agents, [choice.id]: event.target.checked },
                          });
                        }}
                      />
                      <AgentBadge
                        mark={
                          agent?.mark ??
                          plugin?.mark ??
                          builtinAgent(choice.id)?.mark ??
                          choice.id.slice(0, 2).toUpperCase()
                        }
                      />
                      <span>
                        <strong>{choice.name}</strong>
                        {file && <code className="agent-manifest">{file}</code>}
                        {plugin?.state === "rejected" && (
                          <span className="preflight-error">
                            Rejected · launch blocked · {plugin.reason}
                          </span>
                        )}
                      </span>
                    </label>
                    <div className="agent-global-preferences">
                      <AgentArguments
                        id={choice.id}
                        name={choice.name}
                        value={state.settings.agentArguments[choice.id] ?? []}
                        bypass={agent?.bypassArguments ?? []}
                        save={async (args, expected) => {
                          await saveArguments(choice.id, args, expected);
                        }}
                      />
                      {!plugin?.reason &&
                        permission(
                          choice.id,
                          choice.name,
                          agent?.permissionLevels || builtinAgent(choice.id)?.permissionLevels,
                        )}
                    </div>
                  </div>
                );
              })}
            </div>
            {source?.config && (
              <div className="agent-global-footer">
                <button
                  type="button"
                  onClick={() => {
                    void source.config?.openFolder().catch(() => {
                      setError("Unable to open config folder");
                    });
                  }}
                >
                  Open config folder
                </button>
              </div>
            )}
          </>
        ) : (
          <>
            <select
              className="agent-machine-picker"
              aria-label="Machine"
              value={scope}
              onChange={(event) => {
                selectScope(event.target.value);
              }}
            >
              {!machines.some((machine) => machine.id === scope) && (
                <option value={scope}>Host no longer registered</option>
              )}
              {machines.map((machine) => (
                <option key={machine.id} value={machine.id}>
                  {machine.name}
                  {machine.host && offline(machine.host) ? " · Offline" : ""}
                </option>
              ))}
            </select>
            {scope === "local" ? (
              <>
                <div className="agent-scope-bar">
                  <span>
                    {report?.checkedAt
                      ? `Last checked ${new Date(report.checkedAt).toLocaleString()}`
                      : "Not checked"}
                  </span>
                  <AgentReload
                    name="This computer"
                    busy={scanning}
                    disabled={!hostsReady}
                    reload={reloadLocal}
                  />
                </div>
                <AgentsStep
                  {...cardProps}
                  receiptEpoch={localRevision}
                  headingRef={headingRef}
                  machine
                  actionsDisabled={!hostsReady}
                  permissionControl={(id, name) =>
                    permission(
                      id,
                      name,
                      report?.agents.find((agent) => agent.id === id)?.permissionLevels ||
                        builtinAgent(id)?.permissionLevels,
                    )
                  }
                />
              </>
            ) : selected ? (
              <>
                <div className="agent-scope-bar">
                  <code>{selected.host}</code>
                  <span>
                    {offline(selected) ? "Offline · " : ""}
                    {selected.observation
                      ? `Last checked ${new Date(selected.observation.lastAgents?.checkedAt ?? selected.observation.checkedAt).toLocaleString()}`
                      : "Not checked"}
                  </span>
                  <AgentReload
                    name={hostDisplayName(selected)}
                    busy={pending.has(selected.host)}
                    disabled={!hostsReady || offline(selected)}
                    reload={() => {
                      reloadHost(selected);
                    }}
                  />
                </div>
                <div
                  className={`agent-cards${offline(selected) ? " agent-stale" : ""}`}
                  tabIndex={0}
                  role="region"
                  aria-label="Machine agents"
                >
                  {choices
                    .filter((choice) => state.settings.agents[choice.id] === true)
                    .map((choice) => {
                      const agent = remoteAgent(selected, choice.id);
                      const recipe = selected.recipes?.find((recipe) => recipe.tool === choice.id);
                      const installing = agentInstall && installAction.tool === choice.id;
                      const busy =
                        pending.has(selected.host) || pending.has(`${selected.host}:${choice.id}`);
                      return (
                        <section className="agent-card" aria-label={choice.name} key={choice.id}>
                          <div className="agent-card-head">
                            <AgentBadge
                              mark={
                                builtinAgent(choice.id)?.mark ?? choice.id.slice(0, 2).toUpperCase()
                              }
                            />
                            <h3>{choice.name}</h3>
                            {agent?.details && (
                              <span className="agent-version">
                                {agent.details.version || "Version unknown"}
                              </span>
                            )}
                            <AgentReload
                              name={choice.name}
                              busy={busy}
                              disabled={!hostsReady || offline(selected)}
                              reload={() => {
                                void act(
                                  [
                                    {
                                      action: "reload",
                                      host: selected.host,
                                      target: { kind: "tool", tool: choice.id },
                                    },
                                    {
                                      action: "reload",
                                      host: selected.host,
                                      target: { kind: "sign-in", tool: choice.id },
                                    },
                                  ],
                                  `${selected.host}:${choice.id}`,
                                );
                              }}
                            />
                          </div>

                          {permission(
                            choice.id,
                            choice.name,
                            builtinAgent(choice.id)?.permissionLevels,
                          )}
                          {agent?.details && (
                            <code className="agent-path agent-remote-path">
                              {agent.details.path}
                            </code>
                          )}
                          {agent?.state === "ready" ? (
                            <div className="agent-setting agent-machine-fact">
                              <span className="agent-label">Sign-in</span>
                              <AgentStatus
                                text={
                                  agent.signIn === "signed-in"
                                    ? "Signed in"
                                    : agent.signIn === "signed-out"
                                      ? "Signed out"
                                      : "Sign-in unknown"
                                }
                              />
                            </div>
                          ) : (
                            <div className="agent-setting agent-machine-fact">
                              <span className="agent-label">Installed</span>
                              <AgentStatus
                                text={
                                  installing
                                    ? checking
                                      ? "Checking…"
                                      : running
                                        ? "Installing…"
                                        : "Install failed"
                                    : status(agent)
                                }
                              />
                            </div>
                          )}
                          {agent?.details && (
                            <div className="agent-setting agent-machine-fact">
                              <span className="agent-label">Capabilities</span>
                              <div className="agent-capabilities">
                                {agent.details.capabilities.map((capability) => (
                                  <span className="agent-capability" key={capability}>
                                    {capability}
                                  </span>
                                ))}
                              </div>
                            </div>
                          )}
                          {choice.id === "agy" && agent?.state === "ready" && (
                            <div className="agent-setting agent-machine-fact">
                              <span>Foom plugin</span>
                              <AgentStatus
                                text={
                                  agent.details?.plugin === "present"
                                    ? "Present · use agy to manage"
                                    : agent.details?.plugin === "not-installed"
                                      ? "Not installed · screen rules"
                                      : "Status unavailable"
                                }
                              />
                              <div>
                                {agent.details?.plugin === "not-installed" &&
                                  (recipe?.pluginInstall || offline(selected)) && (
                                    <button
                                      type="button"
                                      disabled={
                                        !hostsReady ||
                                        busy ||
                                        offline(selected) ||
                                        (inlineAction?.operation === "install-plugin" && running)
                                      }
                                      onClick={() => {
                                        void act(
                                          {
                                            action: "recipe",
                                            host: selected.host,
                                            tool: "agy",
                                            operation: "install-plugin",
                                          },
                                          `${selected.host}:agy`,
                                        );
                                      }}
                                    >
                                      Install plugin
                                    </button>
                                  )}
                              </div>
                            </div>
                          )}
                          {choice.id === "agy" &&
                            inlineAction?.operation === "install-plugin" &&
                            inlineTerminal}
                          {agent?.state === "missing" && recipe?.install && (
                            <button
                              type="button"
                              disabled={!hostsReady || busy || offline(selected) || running}
                              onClick={() => {
                                void act(
                                  {
                                    action: "recipe",
                                    host: selected.host,
                                    tool: choice.id,
                                    operation: "install",
                                  },
                                  `${selected.host}:${choice.id}`,
                                );
                              }}
                            >
                              Attempt install
                            </button>
                          )}
                          {agent?.state === "ready" &&
                            agent.signIn !== "signed-in" &&
                            recipe?.signIn && (
                              <button
                                type="button"
                                disabled={
                                  !hostsReady ||
                                  busy ||
                                  offline(selected) ||
                                  (inlineAction?.operation === "sign-in" &&
                                    inlineAction.tool === choice.id &&
                                    running)
                                }
                                onClick={() => {
                                  void act(
                                    {
                                      action: "recipe",
                                      host: selected.host,
                                      tool: choice.id,
                                      operation: "sign-in",
                                    },
                                    `${selected.host}:${choice.id}`,
                                  );
                                }}
                              >
                                Sign in
                              </button>
                            )}
                          {inlineAction?.operation === "sign-in" &&
                            inlineAction.tool === choice.id &&
                            inlineTerminal}
                        </section>
                      );
                    })}
                </div>
                {installId && !inlineAction && source?.hostTerminal && (
                  <HostTerminal
                    key={installId}
                    id={installId}
                    agentInstall={agentInstall}
                    reveal
                    source={source.hostTerminal}
                    finished={recipeFinished}
                  />
                )}
              </>
            ) : (
              <p>Host no longer registered.</p>
            )}
          </>
        )}
      </div>
    </div>
  );
}
