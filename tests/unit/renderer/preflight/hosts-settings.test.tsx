import { hostSetupFailurePresentation } from "../../../../src/renderer/preflight/host-setup-dialog";
import type { SetupSource } from "../../../../src/renderer/preflight/setup-source.d";
import { viewStream } from "../../../fixtures/view-stream";
import type { TerminalViewSource } from "../../../../src/renderer/terminal/terminal-view-source.d";
import { chmod } from "node:fs/promises";
// @vitest-environment jsdom
import { restartedBrewHost } from "../../main/setup/hosts-saved-fixture";
import { createRef } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import {
  HostsSettings,
  RepositoryHosts,
  hostProgressText,
} from "../../../../src/renderer/preflight/hosts-settings";
import type {
  HostFacts,
  HostSetupFailureReason,
  HostFailure,
  HostCheckProgress,
  HostPreflight,
  HostsAction,
  HostsState,
} from "../../../../src/shared/registered-hosts.d";
const remoteReads = vi.hoisted(() => ({ management: vi.fn(), inventory: vi.fn() }));
vi.mock("../../../../src/main/terminals/remote-transport", () => ({
  remoteManagement: remoteReads.management,
  remoteInventory: remoteReads.inventory,
}));
const facts = {
  codeFolder: "/home/worker/code",
  version: "0.1.0",
  sessions: 2,
  cores: 8,
  load: [1, 2, 3],
  memoryTotal: 8 * 1024 ** 3,
  memoryAvailable: 4 * 1024 ** 3,
  folder: { state: "pass" as const },
  requirements: {
    distro: "debian" as const,
    libc: "supported" as const,
    packageManager: "apt" as const,
  },
  tools: [
    { id: "git", state: "ready" as const, signIn: "unknown" as const },
    { id: "gh", state: "ready" as const, signIn: "signed-in" as const },
  ],
  agents: [{ id: "claude", state: "ready" as const, signIn: "signed-in" as const }],
};
const host = {
  host: "worker",
  registrationId: "00000000-0000-4000-8000-000000000001",
  codeFolder: facts.codeFolder,
  foreignWorktrees: 2,
  foreignSessions: 1,
  result: { ok: true as const, facts },
};
const projectEndpoint = { host: "github.com", protocol: "ssh", port: null } as const;
const preflight: HostPreflight = {
  ssh: { state: "pass" },
  platform: { state: "pass" },
  artifact: { state: "pass" },
  result: host.result,
  repositories: [
    {
      repository: "/local/project",
      originEndpoint: projectEndpoint,
      origin: { state: "pass" },
      checkout: { ...host.result, checkout: { path: "/remote/project", state: "absent" } },
    },
  ],
};
const initial: HostsState = {
  hosts: [host],
  locations: [],
  preflight,
  gitOrigins: [{ repository: "/local/project", ...projectEndpoint }],
};
function saved(state: HostsState): HostsState {
  return {
    ...state,
    hosts: state.hosts.map((entry) => ({
      ...entry,
      ...(state.preflight
        ? { observation: { checkedAt: 1700000000000, preflight: state.preflight } }
        : {}),
    })),
  };
}
function expandHosts() {
  for (const button of screen.queryAllByRole("button", { name: /^Expand /u }))
    fireEvent.click(button);
  for (const summary of screen.queryAllByText("Host facts")) fireEvent.click(summary);
}
async function mount(
  state: HostsState = initial,
  extra: Pick<
    SetupSource,
    "hostTerminal" | "installs" | "githubSignIn" | "githubSignInSessions"
  > = {},
) {
  state = saved(state);
  const api = vi.fn<(action: HostsAction) => Promise<HostsState>>().mockResolvedValue(state);
  const view = render(<HostsSettings source={{ hosts: api, ...extra }} headingRef={createRef()} />);
  const first = state.hosts[0];
  if (first) await screen.findByRole("region", { name: first.host });
  expandHosts();
  return { api, ...view };
}
const scrollIntoView = vi.fn();
Element.prototype.scrollIntoView = scrollIntoView;
afterEach(cleanup);

test("host setup maps every refusal to distinct fixed copy and validates unknown replies", () => {
  const recovery = {
    "setup-unavailable": undefined,
    "setup-cancelled": undefined,
    "setup-running": undefined,
    "host-changed": undefined,
    "repositories-changed": undefined,
    "origin-unavailable": undefined,
    "brief-too-long": undefined,
    "host-key-unknown": "show-host",
    "host-key-changed": "show-host",
    "ssh-login-rejected": undefined,
    "ssh-unreachable": "refresh-host",
    "agent-disabled": "global",
    "agent-missing": "local",
    "agent-prompt-unsupported": "choose-agent",
    "agent-discovery-failed": "local",
    "agent-provider-changed": "local",
    "agent-arguments-invalid": "global",
    "agent-launch-too-large": undefined,
    "agent-permission-conflict": "global",
    "agent-permission-unavailable": "local",
    "agent-permission-acknowledgement": "local",
    "agent-permission-changed": undefined,
    "agent-environment-conflict": undefined,
    "agent-bypass-cancelled": "choose-agent",
    "agent-hooks-conflict": "local",
    "launch-failed": undefined,
  } satisfies Record<
    HostSetupFailureReason,
    ReturnType<typeof hostSetupFailurePresentation>["recovery"]
  >;
  const rendered = Object.entries(recovery).map(([code, action]) => {
    const message = hostSetupFailurePresentation(code);
    expect(message.recovery).toBe(action);
    expect(message.text).toMatch(/^[^\r\n]+\.$/u);
    return message.text;
  });
  expect(new Set(rendered).size).toBe(rendered.length);
  for (const invalid of ["/private/path", "constructor", "host-key-changed\nsecret", null, {}])
    expect(hostSetupFailurePresentation(invalid).text).toBe(
      "The local agent failed to start. Try again.",
    );
});

test("host setup filters repositories, keeps selected entries and surfaces launch failures in the dialog", async () => {
  const launch = Promise.withResolvers<HostsState>();
  const state = saved(initial);
  const api = vi.fn((action: HostsAction) =>
    action.action === "setup-agent" ? launch.promise : Promise.resolve(state),
  );
  render(
    <HostsSettings
      source={{ hosts: api }}
      headingRef={createRef()}
      agents={{ codex: true, claude: true }}
      defaultAgent="codex"
      setupAgents={[
        {
          id: "codex",
          name: "Codex",
          path: "/fake/codex",
          version: "0.155.1",
          hooks: false,
          initialPrompt: true,
          reason: "Fixture",
        },
        {
          id: "claude",
          path: "/fake/claude",
          version: "2.1.285",
          hooks: false,
          initialPrompt: true,
          reason: "Fixture",
        },
      ]}
      repositories={[
        { path: "/local/project", name: "Project" },
        { path: "/local/site", name: "Site" },
      ]}
    />,
  );
  const open = await screen.findByRole("button", { name: "Set up with an agent…" });
  expect(open.classList.contains("primary")).toBe(false);
  fireEvent.click(open);
  const dialog = screen.getByRole("dialog", { name: "Set up worker with an agent" });
  const agent = within(dialog).getByRole("combobox", { name: "Agent" });
  expect(agent).toBe(document.activeElement);
  const filter = within(dialog).getByRole("searchbox", { name: "Filter repositories" });
  fireEvent.change(filter, { target: { value: "other" } });
  expect(within(dialog).getByText("No matches")).toBeTruthy();
  fireEvent.change(filter, { target: { value: "project" } });
  const project = within(dialog).getByRole("checkbox", { name: "Project" });
  fireEvent.click(project);
  fireEvent.change(filter, { target: { value: "site" } });
  expect(project.isConnected).toBe(true);
  fireEvent.click(within(dialog).getByRole("button", { name: "Start agent" }));
  expect(api).toHaveBeenLastCalledWith({
    action: "setup-agent",
    host: "worker",
    registrationId: host.registrationId,
    codeFolder: host.codeFolder,
    agent: "codex",
    repositories: ["/local/project"],
  });
  await act(async () => {
    launch.reject(new Error("Fixture failure"));
    await launch.promise.catch(() => undefined);
  });
  expect(within(dialog).getByRole("alert").textContent).toBe(
    "The local agent failed to start. Try again.",
  );
  fireEvent.change(agent, { target: { value: "claude" } });
  fireEvent.click(project);
  expect(project.isConnected).toBe(false);
  const site = within(dialog).getByRole("checkbox", { name: "Site" });
  fireEvent.click(site);
  api.mockResolvedValueOnce(
    saved({
      ...initial,
      hosts: [{ ...host, setupAgent: { id: "setup-id", name: "Claude Code" } }],
    }),
  );
  fireEvent.click(within(dialog).getByRole("button", { name: "Start agent" }));
  await screen.findByText("Setting up · Claude Code");
  expect(api).toHaveBeenLastCalledWith({
    action: "setup-agent",
    host: "worker",
    registrationId: host.registrationId,
    codeFolder: host.codeFolder,
    agent: "claude",
    repositories: ["/local/site"],
  });
  await waitFor(() => {
    expect(dialog.isConnected).toBe(false);
  });
});

test.each([
  ["agent-permission-conflict", "Open Agents settings"],
  ["agent-disabled", "Open Agents settings"],
  ["agent-prompt-unsupported", "Choose another agent"],
  ["agent-bypass-cancelled", "Open Agents settings"],
  ["ssh-unreachable", "Refresh host"],
  ["host-key-changed", "Review host key"],
] as const)("host setup offers recovery for %s", async (failure, action) => {
  const state = saved(initial);
  const api = vi.fn((request: HostsAction) =>
    Promise.resolve(
      request.action === "setup-agent" ? { ...state, setupAgentFailure: failure } : state,
    ),
  );
  const openLocalAgents = vi.fn();
  const claude = {
    id: "claude",
    path: "/fixture/claude",
    version: "2.1.285",
    initialPrompt: true,
    hooks: false,
    reason: "Fixture",
  };
  render(
    <HostsSettings
      source={{ hosts: api }}
      headingRef={createRef()}
      openLocalAgents={openLocalAgents}
      agents={{ claude: true, codex: true }}
      setupAgents={
        failure === "agent-bypass-cancelled"
          ? [claude]
          : [claude, { ...claude, id: "codex", path: "/fixture/codex" }]
      }
      repositories={[{ path: "/repo", name: "Project" }]}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Set up with an agent…" }));
  const dialog = screen.getByRole("dialog");
  const start = within(dialog).getByRole("button", { name: "Start agent" });
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "Project" }));
  fireEvent.click(start);
  const alert = await within(dialog).findByRole("alert");
  expect(alert.previousElementSibling?.tagName).toBe("FOOTER");
  fireEvent.click(within(alert).getByRole("button", { name: action }));
  if (failure === "agent-prompt-unsupported") {
    expect(document.activeElement).toBe(within(dialog).getByRole("combobox"));
  } else {
    expect(dialog.isConnected).toBe(false);
  }
  if (failure === "agent-permission-conflict" || failure === "agent-disabled")
    expect(openLocalAgents).toHaveBeenCalledWith("global");
  if (failure === "agent-bypass-cancelled") expect(openLocalAgents).toHaveBeenCalledWith("local");
  if (failure === "ssh-unreachable")
    await waitFor(() => {
      expect(api).toHaveBeenCalledWith({
        action: "preflight",
        host: "worker",
        codeFolder: facts.codeFolder,
      });
    });
  if (failure === "host-key-changed")
    expect(screen.getByRole("button", { name: "Collapse worker" })).toBeTruthy();
});

test.each([
  { registrationId: "00000000-0000-4000-8000-000000000002", nickname: "Replacement worker" },
  { codeFolder: "/replacement" },
])("host setup disables Start when live registration facts change (%j)", async (change) => {
  const stream = viewStream();
  const original = { ...host, nickname: "Former worker" };
  stream.data.hosts = saved({ ...initial, hosts: [original] });
  const api = vi.fn(() => Promise.resolve(stream.data.hosts));
  render(
    <HostsSettings
      source={{ hosts: api, views: stream.api }}
      headingRef={createRef()}
      agents={{ codex: true }}
      setupAgents={[
        {
          id: "codex",
          path: "/fixture/codex",
          version: "0.155.1",
          hooks: false,
          initialPrompt: true,
          reason: "Fixture",
        },
      ]}
      repositories={[{ path: "/repo", name: "Project" }]}
    />,
  );
  const open = await screen.findByRole("button", { name: "Set up with an agent…" });
  await waitFor(() => {
    expect(open).toHaveProperty("disabled", false);
  });
  fireEvent.click(open);
  const dialog = screen.getByRole("dialog", { name: "Set up Former worker with an agent" });
  const start = within(dialog).getByRole("button", { name: "Start agent" });
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "Project" }));
  expect(start).toHaveProperty("disabled", false);
  act(() => {
    stream.data.hosts = saved({ ...initial, hosts: [{ ...original, ...change }] });
    stream.push("hosts");
  });
  expect((await within(dialog).findByRole("alert")).textContent).toContain(
    "The host registration changed.",
  );
  expect(start).toHaveProperty("disabled", true);
  fireEvent.click(start);
  expect(api).toHaveBeenCalledExactlyOnceWith({ action: "list" });
});

test("an empty setup dialog stays open on an interior click and closes on backdrop or Escape", async () => {
  await mount();
  const open = screen.getByRole("button", { name: "Set up with an agent…" });
  fireEvent.click(open);
  const dialog = screen.getByRole("dialog", { name: "Set up worker with an agent" });
  expect(within(dialog).getByText("No repositories")).toBeTruthy();
  expect(within(dialog).getByText("No agents available")).toBeTruthy();
  const start = within(dialog).getByRole("button", { name: "Start agent" });
  expect(start.matches(":disabled")).toBe(true);
  fireEvent.click(dialog, { clientX: 0, clientY: 0 });
  expect(dialog.isConnected).toBe(true);
  fireEvent.click(dialog, { clientX: 1, clientY: 1 });
  expect(dialog.isConnected).toBe(false);
  fireEvent.click(open);
  const second = screen.getByRole("dialog", { name: "Set up worker with an agent" });
  fireEvent.keyDown(second, { key: "Escape" });
  fireEvent(second, new Event("cancel", { cancelable: true }));
  expect(second.isConnected).toBe(false);
});

test("running setup is projected from the host view and the explicit reveal handles failure", async () => {
  const state = saved({
    ...initial,
    hosts: [{ ...host, setupAgent: { id: "setup-id", name: "Codex" } }],
  });
  const api = vi.fn((action: HostsAction) =>
    action.action === "show-setup-agent"
      ? Promise.reject(new Error("Unavailable"))
      : Promise.resolve(state),
  );
  render(<HostsSettings source={{ hosts: api }} headingRef={createRef()} />);
  expect(await screen.findByText("Setting up · Codex")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Set up with an agent…" })).toBeNull();
  expandHosts();
  fireEvent.click(screen.getByRole("button", { name: "Show agent" }));
  expect(await screen.findByText("Unable to show setup agent")).toBeTruthy();
});
test.each(["list failed", "snapshot failed", "ready"] as const)(
  "live saved host controls wait for owner-held row retries (%s)",
  async (outcome) => {
    const stream = viewStream();
    stream.data.hosts = { ...saved(initial), viewRevision: 1 };
    const resumed = Promise.withResolvers<HostsState>();
    const api = vi
      .fn<(action: HostsAction) => Promise<HostsState>>()
      .mockReturnValue(resumed.promise);
    const source = { hosts: api, views: stream.api };
    const view = render(<HostsSettings source={source} headingRef={createRef()} />);
    await screen.findByRole("region", { name: "worker" });
    expandHosts();
    expect(screen.getByRole("button", { name: "Check capabilities" }).matches(":disabled")).toBe(
      true,
    );
    expect(api).toHaveBeenCalledExactlyOnceWith({ action: "list" });
    await act(async () => {
      if (outcome === "list failed") resumed.reject(new Error("Cannot resume"));
      else resumed.resolve({ ...saved(initial), viewRevision: 2 });
      await resumed.promise.catch(() => undefined);
    });
    const check = screen.getByRole("button", { name: "Check capabilities" });
    if (outcome === "list failed") expect(screen.getByText("Unable to refresh hosts")).toBeTruthy();
    else {
      expect(check.matches(":disabled")).toBe(true);
      if (outcome === "snapshot failed") {
        act(() => {
          stream.errors.add("hosts");
          stream.push("hosts");
        });
        await screen.findByText("Unable to load hosts");
        const reload = screen.getByRole("button", { name: "Reload git" });
        expect(reload.matches(":disabled")).toBe(false);
        stream.errors.delete("hosts");
        stream.data.hosts = { ...saved(initial), viewRevision: 2 };
        fireEvent.click(reload);
        await waitFor(() => {
          expect(screen.queryByText("Unable to load hosts")).toBeNull();
        });
        expect(api).toHaveBeenCalledWith({
          action: "reload",
          host: "worker",
          target: { kind: "tool", tool: "git" },
        });
      } else
        act(() => {
          stream.data.hosts = { ...saved(initial), viewRevision: 2 };
          stream.push("hosts");
        });
    }
    await waitFor(() => {
      expect(check.matches(":disabled")).toBe(false);
    });
    view.unmount();
  },
);
test("a saved code folder keeps checks pending until the live registration advances", async () => {
  const stream = viewStream();
  const previous = saved(initial);
  stream.data.hosts = previous;
  const updatedFolder = "/home/worker/new";
  const api = vi.fn(
    (action: HostsAction): Promise<HostsState> =>
      Promise.resolve(
        action.action === "change-folder"
          ? { ...previous, result: { ok: true, facts: { ...facts, codeFolder: updatedFolder } } }
          : stream.data.hosts,
      ),
  );
  render(<HostsSettings source={{ hosts: api, views: stream.api }} headingRef={createRef()} />);
  await screen.findByRole("region", { name: host.host });
  expandHosts();
  const check = screen.getByRole("button", { name: "Check capabilities" });
  const setup = screen.getByRole("button", { name: "Set up with an agent…" });
  await waitFor(() => {
    expect(check.matches(":disabled")).toBe(false);
  });
  fireEvent.click(screen.getByRole("button", { name: "Change folder" }));
  fireEvent.change(screen.getByLabelText("Code folder"), { target: { value: "~/new" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => {
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });
  expect(check.matches(":disabled")).toBe(true);
  expect(setup.matches(":disabled")).toBe(true);
  // A coalesced publication can skip over the saved path when another edit follows it.
  act(() => {
    stream.data.hosts = saved({
      ...initial,
      hosts: [{ ...host, codeFolder: "/home/worker/newer" }],
    });
    stream.push("hosts");
  });
  await waitFor(() => {
    expect(check.matches(":disabled")).toBe(false);
  });
  act(() => {
    stream.data.hosts = previous;
    stream.push("hosts");
  });
  await screen.findByText(facts.codeFolder);
  expect(setup.matches(":disabled")).toBe(false);
  expect(check.matches(":disabled")).toBe(false);
});
test("Add host enrolls then runs full preflight, without separate connection/folder tests", async () => {
  let state: HostsState = { hosts: [], locations: [] };
  const api = vi.fn((action: HostsAction) => {
    if (action.action === "add") state = initial;
    return Promise.resolve(state);
  });
  render(<HostsSettings source={{ hosts: api }} headingRef={createRef()} />);
  await screen.findByText("No hosts");
  fireEvent.click(screen.getByRole("button", { name: "Add host" }));
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Add host" }).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("SSH host"), { target: { value: " worker " } });
  fireEvent.change(screen.getByLabelText("Code folder"), { target: { value: "~/code" } });
  fireEvent.click(screen.getByRole("button", { name: "Add host" }));
  await screen.findByRole("region", { name: "worker" });
  await screen.findByText("SSH ✓");
  expect(screen.queryByLabelText("SSH host")).toBeNull();
  expect(api).toHaveBeenCalledWith({ action: "add", host: "worker", codeFolder: "~/code" });
  expect(api).toHaveBeenCalledWith({
    action: "preflight",
    host: "worker",
    codeFolder: host.codeFolder,
  });
});
test("all independent checks, resource facts, refresh, folder editing, End and removal remain available", async () => {
  const { api } = await mount();
  await screen.findByText("Pass · Host key trusted");
  for (const text of [
    "Pass · Supported",
    "Pass · In this build",
    "Pass · Valid",
    "Claude Code",
    "SSH ✓",
    "2 other worktrees",
    "8.0 GiB",
    "4.0 GiB",
    "1.00 · 2.00 · 3.00",
  ])
    expect(screen.getByText(text)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Refresh facts" }));
  await waitFor(() => {
    expect(api).toHaveBeenCalledWith({ action: "refresh", host: "worker" });
  });
  await waitFor(() => {
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Check capabilities" }).disabled,
    ).toBe(false);
  });
  fireEvent.click(screen.getByRole("button", { name: "Check capabilities" }));
  await waitFor(() => {
    expect(api).toHaveBeenCalledWith({
      action: "preflight",
      host: "worker",
      codeFolder: host.codeFolder,
    });
  });
  await waitFor(() => {
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Change folder" }).disabled).toBe(
      false,
    );
  });
  fireEvent.click(screen.getByRole("button", { name: "Change folder" }));
  fireEvent.change(screen.getByLabelText("Code folder"), { target: { value: "~/new" } });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByLabelText("Code folder")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Change folder" }));
  fireEvent.change(screen.getByLabelText("Code folder"), { target: { value: "~/new" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => {
    expect(api).toHaveBeenCalledWith({
      action: "change-folder",
      host: "worker",
      codeFolder: "~/new",
    });
  });
  await waitFor(() => {
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "End…" }).disabled).toBe(false);
  });
  fireEvent.click(screen.getByRole("button", { name: "End…" }));
  await waitFor(() => {
    expect(api).toHaveBeenCalledWith({ action: "end", host: "worker" });
  });
  expect(screen.queryByRole("button", { name: "Clone here" })).toBeNull();
  await waitFor(() => {
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Remove" }).disabled).toBe(false);
  });
  api.mockResolvedValue({ hosts: [], locations: [] });
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  await screen.findByText("No hosts");
});
test("partial facts retain passes and expose Create plus available Install and Sign in actions", async () => {
  const partialFacts = {
    ...facts,
    folder: { state: "fail" as const, reason: "folder-missing" as const },
    tools: [
      { id: "git", state: "missing" as const, signIn: "unknown" as const },
      { id: "gh", state: "ready" as const, signIn: "signed-out" as const },
    ],
    agents: [
      { id: "codex", state: "missing" as const },
      { id: "pi", state: "unable" as const },
      { id: "custom", state: "ready" as const },
    ],
  };
  const result = { ok: true as const, facts: partialFacts };
  const { api } = await mount({
    ...initial,
    hosts: [
      {
        ...host,
        result,
        recipes: [
          { tool: "git", install: true, signIn: false },
          { tool: "gh", install: true, signIn: true },
        ],
      },
    ],
    preflight: {
      ...preflight,
      result,
      repositories: [
        {
          repository: "/local/project",
          originEndpoint: projectEndpoint,
          origin: { state: "fail", reason: "origin-auth" },
          checkout: {
            ...host.result,
            checkout: { path: "/remote/project", state: "absent" as const },
          },
        },
      ],
    },
  });
  await screen.findByText("Pass · Host key trusted");
  expect(screen.getByText(/Code folder does not exist/u)).toBeTruthy();
  expect(screen.getByText("SSH · key not accepted").closest(".host-fail")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Fix" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Install codex" })).toBeNull();
  expect(screen.getByText("Unable to check")).toBeTruthy();
  for (const [button, action] of [
    ["Create", { action: "create-folder", host: "worker" }],
    ["Install git", { action: "recipe", host: "worker", tool: "git", operation: "install" }],
    ["Sign in gh", { action: "recipe", host: "worker", tool: "gh", operation: "sign-in" }],
  ] as const) {
    await waitFor(() => {
      expect(screen.getByRole<HTMLButtonElement>("button", { name: button }).disabled).toBe(false);
    });
    fireEvent.click(screen.getByRole("button", { name: button }));
    await waitFor(() => {
      expect(api).toHaveBeenCalledWith(action);
    });
  }
  api.mockResolvedValue({ ...initial, recipeFailure: "recipe-unavailable" });
  await waitFor(() => {
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Sign in gh" }).disabled).toBe(
      false,
    );
  });
  fireEvent.click(screen.getByRole("button", { name: "Sign in gh" }));
  await screen.findByText("Recipe unavailable for this host");
});
test.each([false, true])(
  "Mac observations: CLT, protected folder and power warnings (%s)",
  async (ready) => {
    const result = {
      ok: true as const,
      facts: {
        ...facts,
        requirements: {
          distro: "darwin" as const,
          libc: "supported" as const,
          packageManager: "brew" as const,
          mac: { commandLineTools: ready, protectedFolder: !ready, staysAwake: ready },
        },
      },
    };
    await mount({ ...initial, hosts: [{ ...host, result }], preflight: { ...preflight, result } });
    await screen.findByText("Command Line Tools");
    expect(
      screen.getByText(ready ? "Pass · Stays awake" : "Warning · Sleeps when idle"),
    ).toBeTruthy();
    if (!ready) {
      expect(screen.getByText("Do this on the Mac")).toBeTruthy();
      expect(screen.getByText("Warning · Protected folder").closest(".host-neutral")).toBeTruthy();
      expect(screen.getByText("Warning · Sleeps when idle").closest(".host-neutral")).toBeTruthy();
      expect(screen.getByText("Needs Command Line Tools")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Install git" })).toBeNull();
    }
  },
);
const failures: [HostFailure, string][] = [
  ["unreachable", "Host unreachable"],
  ["unsupported", "Unsupported host platform"],
  ["libc-too-old", "Unsupported · glibc < 2.28"],
  ["libc-unsupported", "Unsupported · musl libc"],
  ["artifact-unavailable", "Unavailable in this build"],
  ["facts-unavailable", "Host daemon needs an update for host facts"],
  ["folder-missing", "Code folder does not exist"],
  ["folder-refused", "Code folder unavailable"],
  ["unsafe-folder", "Code folder ownership or permissions are unsafe"],
  ["origin-unavailable", "Repository origin unavailable"],
  ["origin-auth", "Origin authentication failed"],
  ["origin-host-key", "Origin SSH host key is not trusted"],
  ["origin-unreachable", "Origin unreachable"],
  ["timed-out", "Git operation timed out"],
  ["checkout-invalid", "Checkout validation failed"],
  ["clone-failed", "Could not clone from origin"],
  ["checkout-refused", "Checkout unavailable"],
  ["version-mismatch", "Host version mismatch"],
  ["provider-invalid", "Agent configuration unavailable"],
  ["configuration-changed", "Agent configuration changed"],
  ["invalid-reply", "Invalid host reply"],
  ["cancelled", "Host check cancelled"],
];
test.each(failures)(
  "fixed %s reason appears once beside independent unrun checks",
  async (reason, label) => {
    const result = { ok: false as const, reason };
    await mount({
      ...initial,
      hosts: [{ ...host, result }],
      preflight: {
        ssh: { state: "pass" },
        platform: { state: "fail", reason },
        artifact: { state: "not-checked" },
        result,
        repositories: [],
      },
    });
    await screen.findAllByText(label);
    const row = screen.getByText("Platform", { exact: true }).closest(".host-check-row");
    expect(row?.querySelector(".host-status")?.lastElementChild?.textContent).toBe(label);
    expect(screen.getByText("Pass · Host key trusted")).toBeTruthy();
    expect(screen.getAllByText("Not checked").length).toBeGreaterThan(1);
  },
);
test("legacy and missing facts stay unknown; pending checks and rejected promises use fixed messages", async () => {
  const { api, unmount } = await mount({
    hosts: [
      { ...host, host: "unchecked", codeFolder: "/code", result: undefined },
      {
        ...host,
        result: {
          ...host.result,
          facts: {
            codeFolder: facts.codeFolder,
            version: facts.version,
            sessions: facts.sessions,
            cores: facts.cores,
            load: facts.load,
            memoryTotal: facts.memoryTotal,
            memoryAvailable: facts.memoryAvailable,
            agents: facts.agents,
          },
        },
      },
    ],
    locations: [],
  });
  await screen.findAllByText("git / gh");
  await waitFor(() => {
    expect(
      screen.getAllByRole<HTMLButtonElement>("button", { name: "Check capabilities" })[0]?.disabled,
    ).toBe(false);
  });
  api.mockRejectedValue(new Error("RAW SECRET"));
  fireEvent.click(
    screen.getAllByRole("button", { name: "Check capabilities" })[0] ?? document.body,
  );
  await screen.findByText("Unable to update hosts");
  expect(screen.queryByText("RAW SECRET")).toBeNull();
  unmount();
  const view = await mount();
  await screen.findByText("Pass · Host key trusted");
  let resolve: ((state: HostsState) => void) | undefined;
  view.api.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Check capabilities" }));
  expect(screen.getByText("Checking host…")).toBeTruthy();
  view.unmount();
  resolve?.(initial);
});
test("initial load rejection, cancelled add, absent API and unmount during initial preflight", async () => {
  const api = vi
    .fn<(action: HostsAction) => Promise<HostsState>>()
    .mockRejectedValue(new Error("secret"));
  const view = render(<HostsSettings source={{ hosts: api }} headingRef={createRef()} />);
  await screen.findByText("Unable to load hosts");
  api.mockResolvedValue({
    hosts: [],
    locations: [],
    result: { ok: false, reason: "invalid-reply" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Add host" }));
  fireEvent.change(screen.getByLabelText("SSH host"), { target: { value: "worker" } });
  fireEvent.click(screen.getByRole("button", { name: "Add host" }));
  await screen.findByText("Invalid host reply");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByLabelText("SSH host")).toBeNull();
  view.unmount();
  const absent = render(<HostsSettings source={{}} headingRef={createRef()} />);
  await waitFor(() => {
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Add host" }).disabled).toBe(
      false,
    );
  });
  fireEvent.click(screen.getByRole("button", { name: "Add host" }));
  fireEvent.change(screen.getByLabelText("SSH host"), { target: { value: "worker" } });
  fireEvent.click(screen.getByRole("button", { name: "Add host" }));
  await waitFor(() => {
    expect(screen.queryByText("Checking…")).toBeNull();
  });
  absent.unmount();
  let resolve: ((state: HostsState) => void) | undefined;
  api.mockResolvedValueOnce(initial).mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const pending = render(<HostsSettings source={{ hosts: api }} headingRef={createRef()} />);
  await screen.findByRole("region", { name: "worker" });
  expandHosts();
  fireEvent.click(screen.getByRole("button", { name: "Check capabilities" }));
  await waitFor(() => {
    expect(api).toHaveBeenCalledWith({
      action: "preflight",
      host: "worker",
      codeFolder: host.codeFolder,
    });
  });
  pending.unmount();
  resolve?.(initial);
});
const repositories = [
  { name: "project", path: "/local/project" },
  { name: "changed", path: "/local/changed" },
  { name: "clean", path: "/local/clean" },
];
function locations(): HostsState {
  return {
    ...initial,
    locations: repositories.map((repo, index) => ({
      host: "worker",
      repository: repo.path,
      result: {
        ...host.result,
        checkout: {
          path: `/remote/${repo.name}`,
          state: index === 0 ? "absent" : index === 1 ? "changed" : "clean",
        },
      },
    })),
  };
}
test("repository locations show only existing checkouts and never offer cloning", async () => {
  const api = vi.fn<(action: HostsAction) => Promise<HostsState>>().mockResolvedValue(locations());
  render(<RepositoryHosts source={{ hosts: api }} repositories={repositories} />);
  const remote = await screen.findByRole("region", { name: "worker" });
  expect(remote.querySelectorAll(".host-repository-row")).toHaveLength(2);
  for (const text of ["Clone here", "Not checked out", "Changes", "Clean"])
    expect(screen.queryByText(text)).toBeNull();
  api.mockRejectedValueOnce(new Error("private"));
  fireEvent.click(screen.getByRole("button", { name: "Refresh locations" }));
  await screen.findByText("Unable to check locations");
  fireEvent.click(screen.getByRole("button", { name: "Refresh locations" }));
  await waitFor(() => {
    expect(screen.queryByRole("alert")).toBeNull();
  });
  expect(api.mock.calls.every(([action]) => action.action === "locations")).toBe(true);
});
test("location load rejection, missing observations and unmount before locations settle", async () => {
  const api = vi
    .fn<(action: HostsAction) => Promise<HostsState>>()
    .mockRejectedValue(new Error("secret"));
  const view = render(<RepositoryHosts source={{ hosts: api }} repositories={repositories} />);
  await screen.findByText("Unable to check locations");
  view.unmount();
  api.mockResolvedValue({
    ...initial,
    locations: [{ host: "worker", repository: "/local/project", result: host.result }],
  });
  const unknown = render(<RepositoryHosts source={{ hosts: api }} repositories={repositories} />);
  await screen.findByRole("region", { name: "worker" });
  expect(screen.queryByText("Not checked")).toBeNull();
  unknown.unmount();
  let resolve: ((state: HostsState) => void) | undefined;
  api.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const pending = render(<RepositoryHosts source={{ hosts: api }} repositories={repositories} />);
  pending.unmount();
  resolve?.(initial);
});
test.each([true, false])(
  "copies send only registered identifiers, capability available %s",
  async (available) => {
    const copyHost = vi.fn(async () => {});
    const source = {
      hosts: () => Promise.resolve(locations()),
      ...(available ? { copyHost } : {}),
    };
    const view = render(<HostsSettings source={source} headingRef={createRef()} />);
    await screen.findByRole("region", { name: "worker" });
    expandHosts();
    fireEvent.click(await screen.findByRole("button", { name: "Copy host alias" }));
    fireEvent.click(screen.getByRole("button", { name: "Copy code folder" }));
    if (available)
      expect(copyHost).toHaveBeenLastCalledWith({ kind: "copy-host-code-folder", host: "worker" });
    else
      await waitFor(() => {
        expect(screen.getAllByText("Unable to copy")).toHaveLength(2);
      });
    view.unmount();
    render(<RepositoryHosts source={source} repositories={repositories} />);
    await screen.findByText("/remote/changed");
    for (const button of screen.getAllByRole("button", { name: "Copy checkout path" }))
      fireEvent.click(button);
    if (available)
      expect(copyHost).toHaveBeenCalledWith({
        kind: "copy-checkout-path",
        host: "worker",
        repository: "/local/changed",
      });
    else
      await waitFor(() => {
        expect(screen.getAllByText("Unable to copy")).toHaveLength(5);
      });
  },
);

test("ready hosts list checkout paths without rendering dirty or clone state", async () => {
  await mount({
    ...initial,
    preflight: {
      ...preflight,
      repositories: [
        {
          repository: "/local/project",
          originEndpoint: projectEndpoint,
          origin: { state: "pass" },
          checkout: { ...host.result, checkout: { path: "/remote/project", state: "changed" } },
        },
      ],
    },
  });
  await screen.findByText("Ready");
  const details = screen.getByText("Host facts").closest("details");
  expect(details?.open).toBe(true);
  expect(screen.getByText("/remote/project").closest("details")).toBe(details);
  expect(details?.querySelector(".host-checkouts li")?.textContent).toBe(
    "project · /remote/project",
  );
  expect(screen.queryByRole("button", { name: "Clone here" })).toBeNull();
});
test("unknown distro offers no install recipe and initial preflight failures stay fixed", async () => {
  const result = {
    ...host.result,
    facts: {
      ...facts,
      requirements: {
        distro: "unknown" as const,
        libc: "supported" as const,
        packageManager: "none" as const,
      },
    },
  };
  const api = vi
    .fn<(action: HostsAction) => Promise<HostsState>>()
    .mockResolvedValueOnce({ ...initial, hosts: [{ ...host, result }] })
    .mockRejectedValueOnce(new Error("secret"));
  render(<HostsSettings source={{ hosts: api }} headingRef={createRef()} />);
  await screen.findByRole("region", { name: "worker" });
  expandHosts();
  fireEvent.click(screen.getByRole("button", { name: "Check capabilities" }));
  await screen.findByText("Unable to update hosts");
});
test("a full check shows its SSH failure alongside a checklist save failure", async () => {
  const { api } = await mount();
  await screen.findByText("Pass · Host key trusted");
  api.mockImplementation((action) =>
    Promise.resolve(
      action.action === "preflight"
        ? {
            ...saved(initial),
            preflight: {
              ...preflight,
              ssh: { state: "fail", reason: "host-key-changed" },
              result: { ok: false, reason: "host-key-changed" },
            },
            preflightSaveFailed: true,
          }
        : saved(initial),
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: "Check capabilities" }));
  await screen.findByText("Unable to update hosts");
  expect(screen.getByText("Host key changed")).toBeTruthy();
  expect(screen.queryByText("Pass · Host key trusted")).toBeNull();
});
test("absent checkouts have no clone state or clone control in Hosts", async () => {
  await mount();
  expect(screen.queryByText("Not checked out")).toBeNull();
  expect(screen.queryByRole("button", { name: "Clone here" })).toBeNull();
  expect(screen.queryByText("Checked out repositories")).toBeNull();
});

test("Mac protected-folder warning never hides a missing-folder failure or its Create action", async () => {
  const result = {
    ok: true as const,
    facts: {
      ...facts,
      folder: { state: "fail" as const, reason: "folder-missing" as const },
      requirements: {
        distro: "darwin" as const,
        libc: "supported" as const,
        packageManager: "brew" as const,
        mac: { commandLineTools: true, protectedFolder: true, staysAwake: true },
      },
    },
  };
  await mount({ ...initial, hosts: [{ ...host, result }], preflight: { ...preflight, result } });
  await screen.findByText("Code folder does not exist · Protected folder");
  expect(screen.getByRole("button", { name: "Create" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Change folder" })).toBeTruthy();
});

test("a failed connection row is not repeated as helper copy, and credential tips only accompany auth failures", async () => {
  const result = { ok: false as const, reason: "artifact-unavailable" as const };
  const view = await mount({
    ...initial,
    hosts: [{ ...host, result }],
    preflight: {
      ...preflight,
      result,
      artifact: { state: "fail", reason: "artifact-unavailable" },
      repositories: [
        {
          repository: "/local/project",
          originEndpoint: projectEndpoint,
          origin: { state: "fail", reason: "artifact-unavailable" },
          checkout: result,
        },
      ],
    },
  });
  await screen.findByText("Unavailable in this build", { selector: ".host-status span" });
  const origin = screen.getByText("GitHub").closest(".host-check-row");
  expect(origin?.textContent).toContain("Not checked");
  expect(origin?.querySelector(".host-fail")).toBeNull();
  expect(screen.queryByText("Needs you")).toBeNull();
  expect(screen.queryByText("This build has no remote host support", { exact: true })).toBeNull();
  expect(screen.queryByLabelText("Git access fixes")).toBeNull();
  view.unmount();
  await mount({
    hosts: [{ ...host, result: { ok: false, reason: "version-mismatch" } }],
    locations: [],
  });
  expect(
    (await screen.findByText("Host version mismatch")).closest(".host-check-row")?.textContent,
  ).toContain("Remote daemon");
});

test("host aliases and agent IDs are literal data even when they name object prototypes", async () => {
  const result = {
    ok: true as const,
    facts: { ...facts, agents: [{ id: "constructor", state: "unable" as const }] },
  };
  const state: HostsState = { hosts: [{ ...host, host: "constructor", result }], locations: [] };
  let finish: ((next: HostsState) => void) | undefined;
  const pending = new Promise<HostsState>((resolve) => {
    finish = resolve;
  });
  const api = vi.fn((action: HostsAction) =>
    action.action === "preflight" ? pending : Promise.resolve(state),
  );
  render(<HostsSettings source={{ hosts: api }} headingRef={createRef()} />);
  await screen.findByRole("region", { name: "constructor" });
  expandHosts();
  fireEvent.click(screen.getByRole("button", { name: "Check capabilities" }));
  expect(screen.getAllByText("constructor")).toHaveLength(3);
  await act(async () => {
    finish?.({ ...state, preflight: { ...preflight, result } });
    await pending;
  });
  await screen.findByText("Pass · Host key trusted");
  expect(screen.getAllByText("constructor")).toHaveLength(3);
});

test("inline host names validate, save without preflight, cancel and restore the default", async () => {
  let state: HostsState = {
    ...initial,
    hosts: [
      { ...host, host: "me@worker.local" },
      { ...host, host: "other", nickname: "Other box" },
    ],
  };
  const api = vi.fn<(action: HostsAction) => Promise<HostsState>>().mockImplementation((action) => {
    if (action.action === "rename")
      state = {
        ...state,
        hosts: state.hosts.map((entry) =>
          entry.host === action.host
            ? action.nickname
              ? { ...entry, nickname: action.nickname }
              : {
                  host: entry.host,
                  codeFolder: entry.codeFolder,
                  registrationId: entry.registrationId,
                }
            : entry,
        ),
      };
    return Promise.resolve(state);
  });
  render(<HostsSettings source={{ hosts: api }} headingRef={createRef()} />);
  await screen.findByRole("region", { name: "me@worker.local" });
  expandHosts();
  await screen.findByRole("button", { name: "Rename worker" });
  await waitFor(() => {
    expect(
      screen
        .getAllByRole<HTMLButtonElement>("button", { name: "Check capabilities" })
        .every((button) => !button.disabled),
    ).toBe(true);
  });
  api.mockClear();
  fireEvent.click(screen.getByRole("button", { name: "Rename worker" }));
  const input = screen.getByRole<HTMLInputElement>("textbox", { name: "Host nickname" });
  expect(input.getAttribute("placeholder")).toBe("worker");
  fireEvent.change(input, { target: { value: "other BOX" } });
  expect(screen.getByRole("alert").textContent).toBe("Name already used");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save name" }).disabled).toBe(true);
  fireEvent.keyDown(input, { key: "Enter" });
  if (input.form) fireEvent.submit(input.form);
  expect(api).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: "Build box" } });
  fireEvent.keyDown(input, { key: "Enter" });
  if (input.form) fireEvent.submit(input.form);
  await screen.findByRole("button", { name: "Rename Build box" });
  expect(api.mock.calls).toEqual([
    [{ action: "rename", host: "me@worker.local", nickname: "Build box" }],
  ]);
  expect(screen.getByText("me@worker.local")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Rename Build box" }));
  fireEvent.keyDown(screen.getByLabelText("Host nickname"), { key: "Escape" });
  expect(screen.queryByLabelText("Host nickname")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Rename Build box" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.click(screen.getByRole("button", { name: "Rename Build box" }));
  api.mockRejectedValueOnce(new Error("disk"));
  fireEvent.click(screen.getByRole("button", { name: "Save name" }));
  await screen.findByText("Unable to rename host");
  fireEvent.change(screen.getByLabelText("Host nickname"), { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "Save name" }));
  await screen.findByRole("button", { name: "Rename worker" });
});

test("progress text follows the observed phase and repository position", () => {
  const progress: HostCheckProgress = {
    host: "worker",
    phase: "inspect",
    repositories: [{ repository: "/local/first" }, { repository: "C:\\code\\foom" }],
  };
  expect(hostProgressText(undefined)).toBe("Checking host…");
  expect(hostProgressText(progress)).toBe("Checking host…");
  expect(hostProgressText({ ...progress, phase: "origin", repository: "C:\\code\\foom" })).toBe(
    "Checking Git access · foom (2 of 2)",
  );
  expect(hostProgressText({ ...progress, phase: "checkout", repository: "/local/first" })).toBe(
    "Checking checkout · first (1 of 2)",
  );
});
test("first check renders pending repository rows and replaces them with observations", async () => {
  let finish: ((state: HostsState) => void) | undefined;
  const pending = new Promise<HostsState>((resolve) => {
    finish = resolve;
  });
  let progress: HostCheckProgress = {
    host: "worker",
    phase: "origin",
    repository: "/local/project",
    result: host.result,
    repositories: [{ repository: "/local/project" }, { repository: "/local/next" }],
  };
  const api = vi.fn((action: HostsAction) =>
    action.action === "preflight"
      ? pending
      : Promise.resolve(
          action.action === "progress" ? { ...initial, progress: [progress] } : initial,
        ),
  );
  const view = render(<HostsSettings source={{ hosts: api }} headingRef={createRef()} />);
  await screen.findByRole("region", { name: "worker" });
  expandHosts();
  fireEvent.click(screen.getByRole("button", { name: "Check capabilities" }));
  await screen.findByText("Checking Git access · project (1 of 2)");
  expect(screen.getByText("SSH · Checking…")).toBeTruthy();
  expect(screen.queryByText("Repository · next")).toBeNull();
  expect(view.container.querySelector(".host-throbber")?.getAttribute("aria-hidden")).toBe("true");
  progress = {
    ...progress,
    phase: "checkout",
    repositories: [
      { repository: "/local/project", originEndpoint: projectEndpoint, origin: { state: "pass" } },
      { repository: "/local/next" },
    ],
  };
  await screen.findByText("Checking checkout · project (1 of 2)");
  expect(screen.getByText("SSH ✓")).toBeTruthy();
  act(() => {
    finish?.(initial);
  });
  await waitFor(() => {
    expect(view.container.querySelector(".host-throbber")).toBeNull();
  });
  expect(view.container.querySelector(".host-throbber")).toBeNull();
  const calls = api.mock.calls.length;
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(api).toHaveBeenCalledTimes(calls);
});
test("progress polling failures leave the authoritative check running; unmount ignores late reads", async () => {
  let resolveProgress: ((state: HostsState) => void) | undefined;
  const late = new Promise<HostsState>((resolve) => {
    resolveProgress = resolve;
  });
  const api = vi.fn<(action: HostsAction) => Promise<HostsState>>();
  api.mockImplementation((action) =>
    action.action === "preflight"
      ? new Promise(() => {})
      : action.action === "progress"
        ? Promise.reject(new Error("unavailable"))
        : Promise.resolve(initial),
  );
  const view = render(<HostsSettings source={{ hosts: api }} headingRef={createRef()} />);
  await screen.findByRole("region", { name: "worker" });
  expandHosts();
  fireEvent.click(screen.getByRole("button", { name: "Check capabilities" }));
  await screen.findByText("Checking host…");
  api.mockImplementation((action) =>
    action.action === "progress" ? late : Promise.resolve(initial),
  );
  await waitFor(() => {
    expect(
      api.mock.calls.filter(([action]) => action.action === "progress").length,
    ).toBeGreaterThan(1);
  });
  view.unmount();
  act(() => {
    resolveProgress?.({
      ...initial,
      progress: [{ host: "worker", phase: "inspect", repositories: [] }],
    });
  });
});

test("usable hosts keep optional missing agents, sign-in and checkouts neutral", async () => {
  const result = {
    ...host.result,
    facts: {
      ...facts,
      tools: [
        { id: "git", state: "ready" as const, signIn: "unknown" as const },
        { id: "gh", state: "missing" as const, signIn: "unknown" as const },
      ],
      agents: [
        ...facts.agents,
        { id: "opencode", state: "missing" as const },
        { id: "pi", state: "missing" as const },
      ],
    },
  };
  await mount({
    ...initial,
    hosts: [{ ...host, result, recipes: [{ tool: "pi", install: true, signIn: false }] }],
    preflight: { ...preflight, result },
  });
  await screen.findByText("Ready");
  expect(screen.queryByText("Not checked out")).toBeNull();
  expect(screen.getAllByText("Not found").every((item) => item.closest(".host-neutral"))).toBe(
    true,
  );
  expect(screen.getByRole("button", { name: "Attempt install pi" })).toBeTruthy();
});
test("host-key repair selects the repository and its checked endpoint", async () => {
  const state: HostsState = {
    ...initial,
    preflight: {
      ...preflight,
      repositories: [
        {
          repository: "/local/project",
          originEndpoint: projectEndpoint,
          origin: { state: "fail", reason: "origin-host-key" },
          checkout: {
            ...host.result,
            checkout: {
              path: "/remote/project",
              state: "clean",
            },
          },
        },
      ],
    },
  };
  const { api } = await mount(state);
  await waitFor(() => {
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Trust host key…" }).disabled,
    ).toBe(false);
  });
  fireEvent.click(screen.getByRole("button", { name: "Trust host key…" }));
  await waitFor(() => {
    expect(api).toHaveBeenCalledWith({
      action: "trust-origin",
      host: "worker",
      repository: "/local/project",
      endpoint: projectEndpoint,
    });
  });
});
test.each([false, true])(
  "host removal keeps a live origin repair stoppable (approved: %s)",
  async (approved) => {
    const repository = "/local/project";
    const state = saved({
      ...initial,
      preflight: {
        ...preflight,
        repositories: [
          {
            repository,
            originEndpoint: projectEndpoint,
            origin: { state: "fail", reason: "origin-host-key" },
            checkout: { ...host.result, checkout: { path: "/remote/project", state: "clean" } },
          },
        ],
      },
    });
    const stop = vi.fn(() => Promise.resolve());
    const { api } = await mount(state, {
      hostTerminal: {
        stop,
        createView: () => ({
          mount: () => () => {},
          open: async () => {},
          hide: async () => {},
          focus: () => {},
          subscribe: () => () => {},
          getSnapshot: () => ({
            status: "",
            state: "quiet_ok",
            visible: true,
            attaching: false,
            toggleLabel: "",
            toggleDisabled: false,
            restartDisabled: false,
          }),
        }),
        observe: (_id, listener) => {
          listener({ exited: false });
          return () => {};
        },
      },
    });
    const removal = Promise.withResolvers<HostsState>();
    api.mockImplementation((action) => {
      if (action.action === "remove") return removal.promise;
      return Promise.resolve(
        action.action === "trust-origin" ? { ...state, recipeSession: "trust" } : state,
      );
    });
    const trust = screen.getByRole("button", { name: "Trust host key…" });
    fireEvent.click(trust);
    const terminal = await screen.findByRole("region", { name: "Origin host key terminal" });
    const stopButton = within(terminal).getByRole("button", { name: "Stop" });
    const remove = screen.getByRole("button", { name: "Remove" });
    fireEvent.click(remove);
    expect(api).toHaveBeenCalledWith({ action: "remove", host: "worker" });
    const next = approved ? { hosts: [], locations: [] } : state;
    api.mockImplementation((action) => Promise.resolve(action.action === "list" ? next : state));
    await act(async () => {
      removal.resolve(next);
      await removal.promise;
    });
    expect(stop).not.toHaveBeenCalled();
    if (approved) {
      const removed = screen.getByRole("region", { name: "Origin trust · worker" });
      fireEvent.click(within(removed).getByRole("button", { name: "Stop" }));
      await waitFor(() => {
        expect(screen.queryByRole("region", { name: "Origin trust · worker" })).toBeNull();
      });
      expect(stop).toHaveBeenCalledExactlyOnceWith("trust");
    } else {
      expect(screen.getByRole("region", { name: "Origin host key terminal" })).toBe(terminal);
      expect(stopButton).toHaveProperty("disabled", false);
      expect(trust).toHaveProperty("disabled", true);
    }
  },
);

test("a pending origin probe keeps the same origin terminal attached and stoppable", async () => {
  scrollIntoView.mockClear();
  const repository = "/local/project";
  const state = {
    ...preflight,
    repositories: [
      {
        repository,
        originEndpoint: projectEndpoint,
        origin: { state: "fail" as const, reason: "origin-host-key" as const },
        checkout: {
          ...host.result,
          checkout: { path: "/remote/project", state: "clean" as const },
        },
      },
    ],
  };
  const probe = Promise.withResolvers<HostsState>();
  const stream = viewStream();
  stream.data.hosts = saved({ ...initial, preflight: state });
  const api = vi.fn((action: HostsAction): Promise<HostsState> => {
    if (action.action === "preflight") {
      stream.data.hosts = saved({ ...initial, preflight: { ...state, repositories: [] } });
      stream.push("hosts");
      return probe.promise;
    }
    return Promise.resolve(
      action.action === "trust-origin"
        ? { ...stream.data.hosts, recipeSession: "trust" }
        : stream.data.hosts,
    );
  });
  const stop = vi.fn(() => Promise.resolve());
  const open = vi.fn(() => Promise.resolve());
  render(
    <HostsSettings
      source={{
        hosts: api,
        views: stream.api,
        hostTerminal: {
          createView: () => ({
            mount: () => () => {},
            open,
            hide: async () => {},
            focus: () => {},
            subscribe: () => () => {},
            getSnapshot: () => ({
              status: "",
              state: "quiet_ok",
              visible: true,
              attaching: false,
              toggleLabel: "",
              toggleDisabled: false,
              restartDisabled: false,
            }),
          }),
          observe: (_id, listener) => {
            listener({ exited: false });
            return () => {};
          },
          stop,
        },
      }}
      headingRef={createRef()}
    />,
  );
  const trust = await screen.findByRole("button", { name: "Trust host key…" });
  await waitFor(() => {
    expect(trust).toHaveProperty("disabled", false);
  });
  fireEvent.click(trust);
  const terminal = await screen.findByRole("region", { name: "Origin host key terminal" });
  await waitFor(() => {
    expect(terminal.getAttribute("aria-busy")).toBe("false");
  });
  fireEvent.click(screen.getByRole("button", { name: "Check capabilities" }));
  await waitFor(() => {
    expect(screen.queryByRole("button", { name: /Git access ·/u })).toBeNull();
  });
  expect(screen.getByRole("region", { name: "Origin host key terminal" })).toBe(terminal);
  expect(open).toHaveBeenCalledExactlyOnceWith("trust");
  expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "start" });
  fireEvent.click(within(terminal).getByRole("button", { name: "Stop" }));
  await waitFor(() => {
    expect(stop).toHaveBeenCalledExactlyOnceWith("trust");
  });

  await act(async () => {
    stream.data.hosts = saved({ ...initial, preflight: state });
    stream.push("hosts");
    probe.resolve(stream.data.hosts);
    await probe.promise;
  });
});

test("reopening Hosts restores each origin terminal independently of other recipes", async () => {
  const repositories = ["/local/one", "/local/two"].map(
    (repository, index) =>
      ({
        repository,
        originEndpoint: { ...projectEndpoint, port: 2222 + index },
        origin: { state: "fail", reason: "origin-host-key" },
        checkout: {
          ...host.result,
          checkout: { path: "/remote/project", state: "clean" },
        },
      }) as const,
  );
  const exit = new Map<string, (state: { exited: boolean; code?: number }) => void>();
  const open = vi.fn(() => Promise.resolve());
  const { api } = await mount(
    {
      ...initial,
      gitOrigins: repositories.map(({ repository, originEndpoint }) => ({
        repository,
        ...originEndpoint,
      })),
      preflight: { ...preflight, repositories },
    },
    {
      installs: {
        sessions: () => new Map([["worker", "install"]]),
        hostActions: () =>
          new Map(
            repositories.map(({ repository, originEndpoint }) => [
              repository,
              { action: "trust-origin", host: "worker", repository, endpoint: originEndpoint },
            ]),
          ),
        hasSessions: () => true,
        running: () => Promise.resolve(true),
        close: () => Promise.resolve(),
        dispose: () => {},
      },
      hostTerminal: {
        createView: () => ({
          mount: () => () => {},
          open,
          hide: async () => {},
          focus: () => {},
          subscribe: () => () => {},
          getSnapshot: () => ({
            status: "",
            state: "quiet_ok",
            visible: true,
            attaching: false,
            toggleLabel: "",
            toggleDisabled: false,
            restartDisabled: false,
          }),
        }),
        observe: (id, listener) => {
          exit.set(id, listener);
          listener({ exited: false });
          return () => {};
        },
      },
    },
  );
  expect(screen.getAllByRole("region", { name: "Origin host key terminal" })).toHaveLength(2);
  expect(screen.getByRole("region", { name: "Install terminal" })).toBeTruthy();
  await waitFor(() => {
    expect(open.mock.calls).toHaveLength(3);
  });
  const refreshed = saved({
    ...initial,
    gitOrigins: repositories.map(({ repository, originEndpoint }) => ({
      repository,
      ...originEndpoint,
    })),
    preflight: {
      ...preflight,
      repositories: repositories.map((row, index) =>
        index === 0 ? { ...row, origin: { state: "pass" } } : row,
      ),
    },
  });
  api.mockResolvedValue(refreshed);
  await act(async () => {
    exit.get("/local/one")?.({ exited: true, code: 1 });
    await Promise.resolve();
  });
  expect(screen.getByText("SSH · Origin SSH host key is not trusted")).toBeTruthy();
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Trust host key for github.com:2223…" })
      .disabled,
  ).toBe(true);
  expect(screen.queryByText(/exit code 1/u)).toBeNull();
  expect(screen.getByText("Verify the fingerprint in SSH")).toBeTruthy();
  expect(screen.getAllByRole("region", { name: "Origin host key terminal" })).toHaveLength(1);
});

test("Git access groups registered origins by host and displays only the protocols in use", async () => {
  const gitOrigins = [
    { repository: "/local/project-0", host: "github.com", protocol: "ssh", port: null },
    { repository: "/local/project-1", host: "github.com", protocol: "ssh", port: null },
    { repository: "/local/project-2", host: "github.com", protocol: "https", port: 443 },
    { repository: "/local/project-3", host: "gitlab.com", protocol: "ssh", port: null },
    { repository: "/local/project-4", host: "forge.test", protocol: "https", port: 443 },
  ] as const;
  const state = saved({
    ...initial,
    gitOrigins,
    preflight: {
      ...preflight,
      repositories: gitOrigins.slice(0, 4).map(({ repository, ...originEndpoint }, index) => ({
        repository,
        originEndpoint,
        origin: index === 3 ? { state: "fail", reason: "origin-auth" } : { state: "pass" },
        checkout: {
          ...host.result,
          checkout: { path: `/remote/project-${String(index)}`, state: "clean" },
        },
      })),
    },
  });
  const { container } = await mount(state);
  const rows = [...container.querySelectorAll(".host-check-row")].filter((row) =>
    row.querySelector(".host-git-protocols"),
  );
  expect(rows.map((row) => row.querySelector(".host-check-name")?.textContent)).toEqual([
    "GitHub",
    "GitLab",
    "forge.test",
  ]);
  expect(
    rows.map((row) =>
      [...row.querySelectorAll(".host-git-protocols > span")].map((status) => status.textContent),
    ),
  ).toEqual([["SSH ✓", "HTTPS ✓"], ["SSH · key not accepted"], ["HTTPS · Not checked"]]);
  expect(rows[1]?.querySelector(".host-fail .host-symbol")).toBeTruthy();
  expect(screen.queryByText(/^Repository ·/u)).toBeNull();
  expect(screen.queryByRole("button", { name: /^Git access/u })).toBeNull();
  expect(screen.queryByRole("button", { name: "Fix" })).toBeNull();
  expect(screen.getByText("/remote/project-0").closest("details")).toBeTruthy();
});

test.each([
  [{ host: "new.example", protocol: "https", port: 443 }, { state: "pass" }, "HTTPS"],
  [
    { host: "new.example", protocol: "ssh", port: 22 },
    { state: "fail", reason: "origin-host-key" },
    "SSH",
  ],
  [
    { host: "old.example", protocol: "ssh", port: 22 },
    { state: "fail", reason: "origin-host-key" },
    "SSH",
  ],
] as const)(
  "Git access discards results from a different endpoint (%j)",
  async (current, origin, label) => {
    const repository = "/local/project";
    await mount({
      ...initial,
      gitOrigins: [{ repository, ...current }],
      preflight: {
        ...preflight,
        repositories: [
          {
            repository,
            origin,
            originEndpoint: { host: "old.example", protocol: "ssh", port: null },
            checkout: host.result,
          },
        ],
      },
    });
    expect(screen.getByText(current.host)).toBeTruthy();
    expect(screen.getByText(`${label} · Not checked`)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Trust host key/u })).toBeNull();
  },
);

test.each([
  [2222, 2223, "Trust host key for forge.test:2222…"],
  [null, 22, "Trust host key for forge.test using SSH config…"],
] as const)(
  "untrusted SSH ports %s and %s in one row can open independent terminals",
  async (firstPort, secondPort, firstLabel) => {
    const gitOrigins = [firstPort, firstPort, secondPort].map((port, index) => ({
      repository: `/local/project-${String(index)}`,
      host: "forge.test",
      protocol: "ssh" as const,
      port,
    }));
    const { api } = await mount({
      ...initial,
      gitOrigins,
      preflight: {
        ...preflight,
        repositories: gitOrigins.map(({ repository, ...originEndpoint }) => ({
          repository,
          originEndpoint,
          origin: { state: "fail", reason: "origin-host-key" },
          checkout: host.result,
        })),
      },
    });
    expect(screen.getAllByText("forge.test")).toHaveLength(1);
    expect(
      screen.getAllByRole("button", { name: /^Trust host key for forge\.test/u }),
    ).toHaveLength(2);
    for (const [port, repository, name] of [
      [secondPort, "/local/project-2", `Trust host key for forge.test:${String(secondPort)}…`],
      [firstPort, "/local/project-0", firstLabel],
    ] as const) {
      const button = screen.getByRole<HTMLButtonElement>("button", { name });
      await waitFor(() => {
        expect(button.disabled).toBe(false);
      });
      fireEvent.click(button);
      expect(api).toHaveBeenCalledWith({
        action: "trust-origin",
        host: "worker",
        repository,
        endpoint: { host: "forge.test", protocol: "ssh", port },
      });
    }
  },
);

test("slow list and independent host checks leave Add enabled and preserve a newly added host", async () => {
  let finishList: ((state: HostsState) => void) | undefined;
  let finishCheck: ((state: HostsState) => void) | undefined;
  const state = saved(initial);
  const added = { ...host, host: "second" };
  const api = vi.fn<(action: HostsAction) => Promise<HostsState>>().mockImplementation((action) => {
    if (action.action === "list")
      return new Promise((resolve) => {
        finishList = resolve;
      });
    if (action.action === "preflight" && action.host === "worker")
      return new Promise((resolve) => {
        finishCheck = resolve;
      });
    if (action.action === "progress") return Promise.resolve(state);
    return Promise.resolve({ ...state, hosts: [...state.hosts, added] });
  });
  render(<HostsSettings source={{ hosts: api }} headingRef={createRef()} />);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Add host" }).disabled).toBe(false);
  await act(async () => {
    finishList?.(state);
    await Promise.resolve();
  });
  expandHosts();
  fireEvent.click(screen.getByRole("button", { name: "Check capabilities" }));
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Remove" }).disabled).toBe(true);
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Rename worker" }).matches(":disabled"),
  ).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Add host" }));
  fireEvent.change(screen.getByLabelText("SSH host"), { target: { value: "second" } });
  fireEvent.click(screen.getByRole("button", { name: "Add host" }));
  await screen.findByRole("region", { name: "second" });
  await waitFor(() => {
    expect(api).toHaveBeenCalledWith({
      action: "preflight",
      host: "second",
      codeFolder: host.codeFolder,
    });
  });
  const second = screen.getByRole("region", { name: "second" });
  await waitFor(() => {
    expect(within(second).getByRole<HTMLButtonElement>("button", { name: "Remove" }).disabled).toBe(
      false,
    );
  });
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Add host" }).disabled).toBe(false);
  await act(async () => {
    finishCheck?.(state);
    await Promise.resolve();
  });
  expect(screen.getByRole("region", { name: "second" })).toBeTruthy();
  expect(api.mock.calls.filter(([action]) => action.action === "preflight")).toHaveLength(2);
});

test("Add becomes available after enrollment while its automatic capability check is still pending", async () => {
  const api = vi
    .fn<(action: HostsAction) => Promise<HostsState>>()
    .mockImplementation((action) =>
      action.action === "preflight"
        ? new Promise(() => {})
        : Promise.resolve(action.action === "list" ? { hosts: [], locations: [] } : initial),
    );
  render(<HostsSettings source={{ hosts: api }} headingRef={createRef()} />);
  fireEvent.click(screen.getByRole("button", { name: "Add host" }));
  fireEvent.change(screen.getByLabelText("SSH host"), { target: { value: "worker" } });
  fireEvent.click(screen.getByRole("button", { name: "Add host" }));
  await screen.findByText("Checking host…");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Add host" }).disabled).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Add host" }));
  expect(
    screen.getByRole<HTMLInputElement>("textbox", { name: "SSH host" }).matches(":disabled"),
  ).toBe(false);
});

test("a restarted Hosts owner restores Brew Install and Sign in buttons without a remote read", async () => {
  const fixture = await restartedBrewHost();
  try {
    const api = vi.fn((action: HostsAction) => fixture.hosts.action(action));
    render(<HostsSettings source={{ hosts: api }} headingRef={createRef()} />);
    await screen.findByRole("region", { name: "mac-fixture" });
    expandHosts();
    for (const name of ["Install git", "Sign in gh", "Sign in codex"]) {
      expect(screen.getByRole<HTMLButtonElement>("button", { name }).disabled).toBe(false);
    }
    expect(screen.getByText("Not found")).toBeTruthy();
    expect(screen.getAllByText("Signed out")).toHaveLength(2);
    expect(api).toHaveBeenCalledExactlyOnceWith({ action: "list" });
    expect(fixture.run).not.toHaveBeenCalled();
    expect(remoteReads.management).not.toHaveBeenCalled();
    expect(remoteReads.inventory).not.toHaveBeenCalled();
  } finally {
    cleanup();
    await fixture.dispose();
  }
});

test("the name and OS appear once in both compact and expanded host headers", async () => {
  const result = {
    ok: true as const,
    facts: {
      ...facts,
      requirements: {
        distro: "darwin" as const,
        libc: "supported" as const,
        packageManager: "brew" as const,
      },
    },
  };
  const state = saved({
    hosts: [{ ...host, nickname: "Build box", result }],
    locations: [],
    preflight: { ...preflight, result },
  });
  const api = vi.fn<(action: HostsAction) => Promise<HostsState>>().mockResolvedValue(state);
  render(<HostsSettings source={{ hosts: api }} headingRef={createRef()} />);
  await screen.findByRole("button", { name: "Expand Build box" });
  for (const action of ["Expand", "Collapse", "Expand"]) {
    expect(screen.getAllByText("Build box")).toHaveLength(1);
    expect(screen.getAllByText("macOS")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: `${action} Build box` }));
  }
  expect(screen.getByRole("button", { name: "Rename Build box" })).toBeTruthy();
  expect(screen.getAllByText("Build box")).toHaveLength(1);
  expect(screen.getAllByText("macOS")).toHaveLength(1);
});

test("row reload keeps other rows usable and does not run a full preflight", async () => {
  const { api } = await mount();
  let finish: ((state: HostsState) => void) | undefined;
  api.mockImplementation((action) =>
    action.action === "progress"
      ? Promise.resolve(saved(initial))
      : new Promise((resolve) => {
          finish = resolve;
        }),
  );
  const button = screen.getByRole("button", { name: "Reload git" });
  fireEvent.click(button);
  expect(button.closest(".host-check-row")?.textContent).toContain("Checking…");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Reload SSH" }).disabled).toBe(
    false,
  );
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Change folder" }).disabled).toBe(
    false,
  );
  expect(
    api.mock.calls.map(([action]) => action).filter((action) => action.action !== "progress"),
  ).toContainEqual({
    action: "reload",
    host: "worker",
    target: { kind: "tool", tool: "git" },
  });
  await act(async () => {
    finish?.(saved(initial));
    await Promise.resolve();
  });
  expect(api.mock.calls.some(([action]) => action.action === "preflight")).toBe(false);
  api.mockRejectedValue(new Error("offline"));
  fireEvent.click(button);
  await waitFor(() => {
    expect(button.closest(".host-check-row")?.textContent).toContain("Unable to check");
  });
  expect(screen.queryByText("Unable to reload host row")).toBeNull();
  api.mockResolvedValue(saved(initial));
  fireEvent.click(button);
  await waitFor(() => {
    expect(button.closest(".host-check-row")?.textContent).not.toContain("Unable to check");
  });
});

test("the subscribed checklist supersedes a local reload failure and a stale reply", async () => {
  const stream = viewStream();
  stream.data.hosts = { ...saved(initial), viewRevision: 1 };
  const lateReply = Promise.withResolvers<HostsState>();
  const unchangedReply = Promise.resolve({ ...saved(initial), viewRevision: 2 });
  const api = vi.fn((action: HostsAction): Promise<HostsState> => {
    if (action.action === "reload")
      return action.target.kind !== "tool"
        ? lateReply.promise
        : action.target.tool === "git"
          ? Promise.reject(new Error("Unable to reload git"))
          : unchangedReply;
    return Promise.resolve(stream.data.hosts);
  });
  render(<HostsSettings source={{ hosts: api, views: stream.api }} headingRef={createRef()} />);
  await screen.findByRole("region", { name: "worker" });
  expandHosts();

  const git = screen.getByRole("button", { name: "Reload git" }).closest(".host-check-row");
  fireEvent.click(screen.getByRole("button", { name: "Reload git" }));
  await screen.findByText("Unable to check");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Reload gh" }));
    await unchangedReply;
  });
  expect(git?.textContent).toContain("Unable to check");
  act(() => {
    stream.data.hosts = { ...saved(initial), viewRevision: 2 };
    stream.push("hosts");
  });
  expect(git?.textContent).toContain("Unable to check");
  fireEvent.click(screen.getByRole("button", { name: "Reload SSH" }));

  const latest = {
    ...preflight,
    ssh: { state: "fail", reason: "host-key-changed" },
  } satisfies HostPreflight;
  act(() => {
    stream.data.hosts = { ...saved({ ...initial, preflight: latest }), viewRevision: 3 };
    stream.push("hosts");
  });
  await waitFor(() => {
    expect(git?.textContent).toContain("Pass · Installed");
  });

  await act(async () => {
    lateReply.resolve({ ...saved(initial), viewRevision: 2 });
    await lateReply.promise;
  });
  expect(screen.getByText("Host key changed")).toBeTruthy();
  expect(screen.queryByText("Pass · Host key trusted")).toBeNull();
});

test("a resource refresh key refusal leaves both the completed SSH row and setup action available", async () => {
  const { api } = await mount();
  api.mockResolvedValue(
    saved({
      ...initial,
      hosts: [
        {
          ...host,
          result: { ok: false, reason: "host-key-changed" },
          factsRefreshFailure: "host-key-changed",
        },
      ],
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Refresh facts" }));
  await screen.findByText("Host key changed");
  expect(screen.getByText("Pass · Host key trusted")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Set up with an agent…" })).toBeTruthy();
  expect(api.mock.calls.some(([action]) => action.action === "preflight")).toBe(false);
});

test.each(["row reload error", "facts refresh"] as const)(
  "a changed SSH key survives a %s when the full check cannot be saved",
  async (scenario) => {
    const { api } = await mount();
    const reload = screen.getByRole("button", { name: "Reload SSH" });
    const row = reload.closest(".host-check-row");
    expect(row?.textContent).toContain("Pass · Host key trusted");
    if (scenario === "row reload error") {
      api.mockRejectedValueOnce(new Error("Cannot save SSH row"));
      fireEvent.click(reload);
      await screen.findByText("Unable to check");
    }
    const changed: HostPreflight = {
      ssh: { state: "fail", reason: "host-key-changed" },
      platform: { state: "not-checked" },
      artifact: { state: "not-checked" },
      result: { ok: false, reason: "host-key-changed" },
      repositories: [],
    };
    const savedState = saved(initial);
    api.mockImplementation((action) =>
      Promise.resolve(
        action.action === "preflight"
          ? { ...savedState, preflight: changed, preflightSaveFailed: true }
          : savedState,
      ),
    );
    const check = screen.getByRole("button", { name: "Check capabilities" });
    fireEvent.click(check);
    await screen.findByText("Unable to update hosts");
    expect(row?.textContent).toContain("Host key changed");

    if (scenario === "facts refresh") {
      api.mockImplementation((action) =>
        Promise.resolve(
          action.action === "refresh"
            ? {
                locations: savedState.locations,
                hosts: savedState.hosts.map((entry) => ({
                  ...entry,
                  result: changed.result,
                  factsRefreshFailure: "host-key-changed",
                })),
              }
            : savedState,
        ),
      );
      fireEvent.click(screen.getByRole("button", { name: "Refresh facts" }));
      await screen.findByText("Host key changed", {
        selector: ".host-details span",
      });
      expect(row?.textContent).toContain("Host key changed");

      fireEvent.click(check);
      await waitFor(() => {
        expect(row?.textContent).toContain("Pass · Host key trusted");
      });
    }
  },
);

test("Add nickname validates inline, preserves invalid or failed input and submits valid names", async () => {
  const { api } = await mount();
  fireEvent.click(screen.getByRole("button", { name: "Add host" }));
  fireEvent.change(screen.getByLabelText("SSH host"), { target: { value: "second" } });
  const input = screen.getByLabelText("Nickname (optional)");
  fireEvent.change(input, { target: { value: "worker" } });
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Add host" }).disabled).toBe(true);
  expect(screen.getByRole("alert").textContent).toBe("Name already used");
  fireEvent.change(input, { target: { value: "a\u202eb" } });
  expect(screen.getByRole("alert").textContent).toContain("Use 1–40");
  const form = input.closest("form");
  if (!form) throw new Error("Missing add form");
  fireEvent.submit(form);
  expect(api.mock.calls.some(([action]) => action.action === "add")).toBe(false);
  fireEvent.change(input, { target: { value: "Build box" } });
  api.mockRejectedValueOnce(new Error("Failed"));
  fireEvent.click(screen.getByRole("button", { name: "Add host" }));
  await screen.findByText("Unable to add host");
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Nickname (optional)" }).value).toBe(
    "Build box",
  );
  expect(api).toHaveBeenCalledWith({
    action: "add",
    host: "second",
    codeFolder: "~/foom",
    nickname: "Build box",
  });
});

test("rename stays editable during checks and a stale check reply preserves the new name", async () => {
  const { api } = await mount();
  let finish: ((state: HostsState) => void) | undefined;
  api.mockImplementation((action) => {
    if (action.action === "preflight")
      return new Promise((resolve) => {
        finish = resolve;
      });
    if (action.action === "rename")
      return Promise.resolve({ ...initial, hosts: [{ ...host, nickname: action.nickname }] });
    return Promise.resolve(initial);
  });
  fireEvent.click(screen.getByRole("button", { name: "Check capabilities" }));
  await waitFor(() => {
    expect(finish).toBeDefined();
  });
  fireEvent.click(screen.getByRole("button", { name: "Rename worker" }));
  fireEvent.change(screen.getByLabelText("Host nickname"), { target: { value: "During check" } });
  fireEvent.click(screen.getByRole("button", { name: "Save name" }));
  await screen.findByRole("button", { name: "Rename During check" });
  await act(async () => {
    finish?.(initial);
    await Promise.resolve();
  });
  expect(screen.getByRole("button", { name: "Rename During check" })).toBeTruthy();
});

test.each(["Build box", ""])(
  "late check replies preserve repeated renames ending with %j",
  async (finalName) => {
    const { api } = await mount();
    let finish: ((state: HostsState) => void) | undefined;
    api.mockImplementation((action) => {
      if (action.action === "preflight")
        return new Promise((resolve) => {
          finish = resolve;
        });
      if (action.action === "rename")
        return Promise.resolve({
          ...initial,
          hosts: [action.nickname ? { ...host, nickname: action.nickname } : host],
        });
      return Promise.resolve(initial);
    });
    const rename = async (from: string, to: string) => {
      fireEvent.click(screen.getByRole("button", { name: `Rename ${from}` }));
      fireEvent.change(screen.getByLabelText("Host nickname"), { target: { value: to } });
      fireEvent.click(screen.getByRole("button", { name: "Save name" }));
      await screen.findByRole("button", { name: `Rename ${to || "worker"}` });
    };
    await rename("worker", "Build box");
    fireEvent.click(screen.getByRole("button", { name: "Check capabilities" }));
    await waitFor(() => {
      expect(finish).toBeDefined();
    });
    await rename("Build box", "Interim");
    await rename("Interim", finalName);
    await act(async () => {
      finish?.({ ...initial, hosts: [{ ...host, nickname: "Interim" }] });
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: `Rename ${finalName || "worker"}` })).toBeTruthy();
  },
);

test("an unrepresentable row failure names Check capabilities only in that row", async () => {
  const failed: HostPreflight = { ...preflight, result: { ok: false, reason: "unreachable" } };
  const { api } = await mount({
    ...initial,
    preflight: failed,
    hosts: [{ ...host, result: failed.result }],
  });
  api.mockRejectedValue(new Error("Unable to display host row without a full check"));
  const button = screen.getByRole("button", { name: "Reload Code folder" });
  fireEvent.click(button);
  await waitFor(() => {
    expect(button.closest(".host-check-row")?.textContent).toContain("Check capabilities required");
  });
  expect(screen.queryByText("Unable to reload host row")).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Reload SSH" }).disabled).toBe(
    false,
  );
  expect(screen.getByText(/Last checked/u).textContent).toContain("Last checked");
});

test("a later live folder reply replaces a transient reload checklist", async () => {
  const raw: HostsState = { hosts: [host], locations: [] };
  const missing = {
    ok: true as const,
    facts: {
      ...facts,
      codeFolder: "/home/worker/new",
      folder: { state: "fail" as const, reason: "folder-missing" as const },
    },
  };
  const api = vi.fn(
    (action: HostsAction): Promise<HostsState> =>
      Promise.resolve(
        action.action === "reload"
          ? { ...raw, preflight: { ...preflight, repositories: [] } }
          : action.action === "change-folder"
            ? {
                hosts: [{ ...host, codeFolder: missing.facts.codeFolder, result: missing }],
                locations: [],
                result: missing,
              }
            : raw,
      ),
  );
  render(<HostsSettings source={{ hosts: api }} headingRef={createRef()} />);
  await screen.findByRole("region", { name: "worker" });
  expandHosts();
  fireEvent.click(screen.getByRole("button", { name: "Reload Code folder" }));
  await screen.findByText("Pass · Valid");
  fireEvent.click(screen.getByRole("button", { name: "Change folder" }));
  fireEvent.change(screen.getByLabelText("Code folder"), {
    target: { value: missing.facts.codeFolder },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByRole("button", { name: "Create" });
  expect(screen.getByText("Code folder does not exist")).toBeTruthy();
  expect(screen.queryByText("Pass · Valid")).toBeNull();
  expect(screen.queryByText(/Last checked/u)).toBeNull();
});

test.skipIf(process.platform === "win32")(
  "Hosts remains readable while queued row saves keep failing",
  async () => {
    const fixture = await restartedBrewHost();
    try {
      await fixture.hosts.action(
        { action: "recipe", host: "mac-fixture", tool: "gh", operation: "install" },
        undefined,
        () => Promise.resolve(),
      );
      await chmod(fixture.root, 0o555);
      const api = (action: HostsAction) => fixture.hosts.action(action);
      render(<HostsSettings source={{ hosts: api }} headingRef={createRef()} />);
      const card = await screen.findByRole("region", { name: "mac-fixture" });
      expandHosts();
      expect(within(card).getAllByText("Unable to save")).toHaveLength(2);
      expect(screen.queryByText("Unable to load hosts")).toBeNull();
    } finally {
      await chmod(fixture.root, 0o700);
      await fixture.dispose();
    }
  },
);

function recipeView(): TerminalViewSource {
  return {
    mount: () => () => {},
    open: async () => {},
    hide: async () => {},
    focus: () => {},
    subscribe: () => () => {},
    getSnapshot: () => ({
      status: "",
      state: "quiet_ok",
      visible: true,
      attaching: false,
      toggleLabel: "",
      toggleDisabled: false,
      restartDisabled: false,
    }),
  };
}

test.each(["ready", "missing", "unable"] as const)(
  "agent install follows the recheck when %s",
  async (state) => {
    const result = {
      ok: true as const,
      facts: { ...facts, agents: [{ id: "codex", state: "missing" as const }] },
    };
    const entry = { ...host, result, recipes: [{ tool: "codex", install: true, signIn: false }] };
    const initialState = saved({ ...initial, hosts: [entry], preflight: { ...preflight, result } });
    const api = vi
      .fn<(action: HostsAction) => Promise<HostsState>>()
      .mockResolvedValue(initialState);
    const observation =
      Promise.withResolvers<(state: { exited: boolean; code?: number }) => void>();
    render(
      <HostsSettings
        agents={{ codex: true }}
        openAgents={() => {}}
        source={{
          hosts: api,
          hostTerminal: {
            createView: recipeView,
            observe: (_id, listener) => {
              listener({ exited: false });
              observation.resolve(listener);
              return () => {};
            },
          },
        }}
        headingRef={createRef()}
      />,
    );
    const attempt = await screen.findByRole("button", { name: "Attempt install codex" });
    api.mockResolvedValueOnce({ ...initialState, recipeSession: "fixture" });
    fireEvent.click(attempt);
    const exit = await observation.promise;
    expect(attempt).toHaveProperty("disabled", true);
    const refreshed = { ...result, facts: { ...facts, agents: [{ id: "codex", state }] } };
    api.mockResolvedValue(
      saved({
        ...initial,
        hosts: [{ ...entry, result: refreshed }],
        preflight: { ...preflight, result: refreshed },
      }),
    );
    act(() => {
      exit({ exited: true, code: state === "ready" ? 7 : 0 });
    });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Reload Codex" }).closest(".host-check-row")
          ?.textContent,
      ).toContain(state === "ready" ? "Pass · Installed" : "Install failed");
    });
    expect(screen.getByRole("region", { name: "Install terminal" })).toBeTruthy();
    expect(api.mock.calls.filter(([request]) => request.action === "recipe")).toHaveLength(1);
  },
);
const recipeExitOutcomes = [
  "refreshed",
  "read failed",
  "live read failed",
  "live read failed before newer view",
  "live read failed before full check",
  "live installed",
  "live still missing",
  "live snapshot failed",
] as const;
test.each(recipeExitOutcomes)(
  "embedded recipe exit waits for its observed tool result (%s)",
  async (outcome) => {
    const observingExit =
      Promise.withResolvers<(state: { exited: boolean; code?: number }) => void>();
    const view = recipeView();
    const missing: HostsState = {
      ...initial,
      preflight: {
        ...preflight,
        result: {
          ok: true,
          facts: { ...facts, tools: [{ id: "git", state: "missing", signIn: "unknown" }] },
        },
      },
      hosts: [{ ...host, recipes: [{ tool: "git", install: true, signIn: false }] }],
    };
    const stream = viewStream();
    stream.data.hosts = { ...saved(missing), viewRevision: 1 };
    const live = outcome.startsWith("live");
    const newerView = outcome === "live read failed before newer view";
    const installed =
      outcome === "live installed" ||
      outcome === "live snapshot failed" ||
      outcome.startsWith("live read failed");
    const api = vi
      .fn<(action: HostsAction) => Promise<HostsState>>()
      .mockResolvedValue(saved(missing));
    const installs: SetupSource["installs"] = {
      sessions: () => new Map(),
      hostActions: () =>
        new Map([
          ["recipe", { action: "recipe", host: host.host, tool: "git", operation: "install" }],
        ]),
      hasSessions: () => false,
      running: () => Promise.resolve(false),
      close: async () => {},
      dispose: () => {},
    };
    const source = {
      hosts: api,
      ...(live ? { views: stream.api } : {}),
      installs,
      hostTerminal: {
        createView: () => view,
        observe: (_id, listener) => {
          observingExit.resolve(listener);
          return () => {};
        },
      },
    } satisfies Pick<SetupSource, "hosts" | "views" | "installs" | "hostTerminal">;
    render(<HostsSettings source={source} headingRef={createRef()} />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Install git" }).matches(":disabled")).toBe(false);
    });
    api.mockResolvedValue({ ...missing, recipeSession: "recipe" });
    fireEvent.click(screen.getByRole("button", { name: "Install git" }));
    await screen.findByRole("region", { name: "Install terminal" });
    const exit = await observingExit.promise;
    const install = screen.getByRole<HTMLButtonElement>("button", { name: "Install git" });
    if (outcome !== "read failed") {
      fireEvent.click(install);
      expect(api.mock.calls.filter(([action]) => action.action === "recipe")).toHaveLength(1);
      expect(install.disabled).toBe(true);
    }
    const listReads = api.mock.calls.filter(([action]) => action.action === "list").length;
    const refresh = Promise.withResolvers<HostsState>();
    api.mockImplementation((action) =>
      action.action === "list" ? refresh.promise : Promise.resolve(missing),
    );
    act(() => {
      exit({ exited: true, code: 0 });
    });
    expect(screen.getByText("Checking…")).toBeTruthy();
    expect(install.disabled).toBe(true);
    const observed = {
      ...saved(installed ? { ...missing, preflight } : missing),
      viewRevision: 3,
    };
    await act(async () => {
      if (outcome.includes("read failed")) refresh.reject(new Error("read failed"));
      else refresh.resolve(observed);
      await refresh.promise.catch(() => undefined);
    });
    if (outcome.startsWith("live read failed")) {
      await screen.findByText("Unable to refresh tool");
      expect(install.disabled).toBe(true);
      const check = screen.getByRole<HTMLButtonElement>("button", {
        name:
          outcome === "live read failed before full check" ? "Check capabilities" : "Reload git",
      });
      const reloaded = Promise.withResolvers<HostsState>();
      api.mockReturnValue(reloaded.promise);
      expect(check.disabled).toBe(false);
      fireEvent.click(check);
      if (newerView) {
        act(() => {
          stream.data.hosts = {
            ...saved({
              ...missing,
              hosts: missing.hosts.map((entry) => ({ ...entry, nickname: "Newer view" })),
            }),
            viewRevision: 4,
          };
          stream.push("hosts");
        });
        await screen.findByRole("button", { name: "Rename Newer view" });
        expect(install.disabled).toBe(true);
      }
      await act(async () => {
        reloaded.resolve(observed);
        await reloaded.promise;
      });
      if (newerView) {
        expect(screen.getByRole("button", { name: "Install git" }).matches(":disabled")).toBe(
          false,
        );
        return;
      }
      fireEvent.click(install);
      expect(api.mock.calls.filter(([action]) => action.action === "recipe")).toHaveLength(1);
      expect(screen.queryByRole("button", { name: "Install git" })).toBeNull();
      const row = screen.getByRole("button", { name: "Reload git" }).closest(".host-check-row");
      expect(row?.textContent).toContain("Pass · Installed");
      act(() => {
        stream.data.hosts = {
          ...saved({
            ...missing,
            hosts: missing.hosts.map((entry) => ({ ...entry, nickname: "Older view" })),
          }),
          viewRevision: 2,
        };
        stream.push("hosts");
      });
      expect(screen.getByRole("button", { name: "Rename worker" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Install git" })).toBeNull();
      act(() => {
        stream.data.hosts = {
          ...saved({
            ...missing,
            hosts: missing.hosts.map((entry) => ({ ...entry, nickname: "Newer view" })),
          }),
          viewRevision: 4,
        };
        stream.push("hosts");
      });
      await screen.findByRole("button", { name: "Rename Newer view" });
      expect(
        (await screen.findByRole("button", { name: "Install git" })).matches(":disabled"),
      ).toBe(false);
      return;
    } else if (outcome === "live snapshot failed") {
      act(() => {
        stream.errors.add("hosts");
        stream.push("hosts");
      });
      await screen.findByText("Unable to load hosts");
      const reload = screen.getByRole<HTMLButtonElement>("button", { name: "Reload git" });
      expect(screen.queryByText("Checking…")).toBeNull();
      expect(reload.disabled).toBe(false);
      expect(install.disabled).toBe(true);
      stream.errors.delete("hosts");
      stream.data.hosts = observed;
      fireEvent.click(reload);
      await waitFor(() => {
        expect(screen.queryByText("Unable to load hosts")).toBeNull();
      });
    } else if (live) {
      expect(screen.getByText("Checking…")).toBeTruthy();
      expect(install.disabled).toBe(true);
      act(() => {
        stream.data.hosts = {
          ...stream.data.hosts,
          hosts: stream.data.hosts.hosts.map((entry) => ({ ...entry, nickname: "Older update" })),
          viewRevision: 2,
        };
        stream.push("hosts");
      });
      await screen.findByRole("button", { name: "Rename Older update" });
      expect(install.disabled).toBe(true);
      act(() => {
        stream.data.hosts = {
          ...observed,
          viewRevision: outcome === "live installed" ? 4 : observed.viewRevision,
        };
        stream.push("hosts");
      });
    }
    await waitFor(() => {
      expect(screen.queryByText("Checking…")).toBeNull();
    });
    if (outcome === "read failed") {
      fireEvent.click(install);
      expect(api.mock.calls.filter(([action]) => action.action === "recipe")).toHaveLength(1);
      expect(screen.getByText("Unable to refresh tool")).toBeTruthy();
      expect(install.disabled).toBe(true);
      const reload = screen.getByRole<HTMLButtonElement>("button", { name: "Reload git" });
      expect(reload.disabled).toBe(false);
      fireEvent.click(reload);
      await waitFor(() => {
        expect(install.disabled).toBe(false);
      });
    } else if (installed) {
      expect(screen.queryByRole("button", { name: "Install git" })).toBeNull();
      expect(
        screen.getByRole("button", { name: "Reload git" }).closest(".host-check-row")?.textContent,
      ).toContain("Pass · Installed");
    } else
      expect(screen.getByRole<HTMLButtonElement>("button", { name: "Install git" }).disabled).toBe(
        false,
      );
    if (!outcome.includes("read failed"))
      expect(api.mock.calls.filter(([action]) => action.action === "list")).toHaveLength(
        listReads + 1,
      );
  },
);

test.each(["ready", "refused", "refused then ready", "rejected"] as const)(
  "Git install stays disabled through its reply and saved result (%s)",
  async (outcome) => {
    const missing = saved({
      ...initial,
      hosts: [{ ...host, recipes: [{ tool: "git", install: true, signIn: false }] }],
      preflight: {
        ...preflight,
        result: {
          ok: true,
          facts: { ...facts, tools: [{ id: "git", state: "missing", signIn: "unknown" }] },
        },
      },
    });
    const stream = viewStream();
    stream.data.hosts = { ...missing, viewRevision: 1 };
    const launch = Promise.withResolvers<HostsState>();
    const api = vi.fn((action: HostsAction) =>
      action.action === "recipe" ? launch.promise : Promise.resolve(stream.data.hosts),
    );
    render(<HostsSettings source={{ hosts: api, views: stream.api }} headingRef={createRef()} />);
    const install = await screen.findByRole<HTMLButtonElement>("button", { name: "Install git" });
    await waitFor(() => {
      expect(install.disabled).toBe(false);
    });
    fireEvent.click(install);
    expect(install.disabled).toBe(true);

    if (outcome === "ready") {
      const observed = { ...saved({ ...missing, preflight }), viewRevision: 2 };
      api.mockImplementation((action) =>
        action.action === "list" ? Promise.resolve(observed) : launch.promise,
      );
      await act(async () => {
        launch.resolve(observed);
        await launch.promise;
      });
      expect(install.disabled).toBe(true);
      expect(screen.getByText("Checking…")).toBeTruthy();
      act(() => {
        stream.data.hosts = observed;
        stream.push("hosts");
      });
      await waitFor(() => {
        expect(screen.queryByRole("button", { name: "Install git" })).toBeNull();
      });
    } else {
      await act(async () => {
        if (outcome.startsWith("refused"))
          launch.resolve({ ...missing, recipeFailure: "recipe-unavailable" });
        else launch.reject(new Error("Fixture rejected install"));
        await launch.promise.catch(() => undefined);
      });
      expect(install.disabled).toBe(true);
      expect(screen.queryByText("Checking…")).toBeNull();
      if (outcome === "refused then ready") {
        await screen.findByText("Recipe unavailable for this host");
        act(() => {
          stream.data.hosts = { ...saved({ ...missing, preflight }), viewRevision: 2 };
          stream.push("hosts");
        });
        await waitFor(() => {
          expect(screen.queryByText("Recipe unavailable for this host")).toBeNull();
        });
        expect(screen.queryByRole("button", { name: "Install git" })).toBeNull();
        const row = screen.getByRole("button", { name: "Reload git" }).closest(".host-check-row");
        expect(row?.textContent).toContain("Pass · Installed");
        return;
      }
      const reload = screen.getByRole<HTMLButtonElement>("button", { name: "Reload git" });
      expect(reload.disabled).toBe(false);
      fireEvent.click(reload);
      await waitFor(() => {
        expect(install.disabled).toBe(false);
      });
    }
  },
);

test("installs on different hosts keep their own terminal panels", async () => {
  const result: HostPreflight["result"] = {
    ok: true,
    facts: { ...facts, tools: [{ id: "git", state: "missing", signIn: "unknown" }] },
  };
  const missing: HostsState = {
    ...initial,
    preflight: { ...preflight, result },
    hosts: [host, { ...host, host: "second" }].map((entry) => ({
      ...entry,
      recipes: [{ tool: "git", install: true, signIn: false }],
    })),
  };
  const { api } = await mount(missing, {
    hostTerminal: {
      createView: () => ({
        mount: () => () => {},
        open: async () => {},
        hide: async () => {},
        focus: () => {},
        subscribe: () => () => {},
        getSnapshot: () => ({
          status: "",
          state: "quiet_ok",
          visible: true,
          attaching: false,
          toggleLabel: "",
          toggleDisabled: false,
          restartDisabled: false,
        }),
      }),
      observe: (_id, listener) => {
        listener({ exited: false });
        return () => {};
      },
    },
  });
  api.mockImplementation((action) =>
    Promise.resolve(
      action.action === "recipe" ? { ...missing, recipeSession: `${action.host}-recipe` } : missing,
    ),
  );
  for (const name of ["worker", "second"]) {
    const card = screen.getByRole("region", { name });
    fireEvent.click(within(card).getByRole("button", { name: "Install git" }));
    await within(card).findByRole("region", { name: "Install terminal" });
  }
  expect(screen.getAllByRole("region", { name: "Install terminal" })).toHaveLength(2);
});

test("returning to Hosts reattaches the window's install without starting another process", async () => {
  const open = vi.fn(() => Promise.resolve());
  const disposed = vi.fn();
  const close = vi.fn(() => Promise.resolve());
  const { api, unmount } = await mount(initial, {
    installs: {
      sessions: () => new Map([["worker", "existing-install"]]),
      hostActions: () =>
        new Map([
          [
            "existing-install",
            { action: "recipe", host: "worker", tool: "git", operation: "install" },
          ],
        ]),
      hasSessions: () => true,
      running: () => Promise.resolve(true),
      close,
      dispose: () => {},
    },
    hostTerminal: {
      createView: () => ({
        mount: () => disposed,
        open,
        hide: () => Promise.resolve(),
        focus: () => {},
        subscribe: () => () => {},
        getSnapshot: () => ({
          status: "",
          state: "quiet_ok",
          visible: true,
          attaching: false,
          toggleLabel: "",
          toggleDisabled: false,
          restartDisabled: false,
        }),
      }),
      observe: (_id, listener) => {
        listener({ exited: false });
        return () => {};
      },
    },
  });
  await screen.findByRole("region", { name: "Install terminal" });
  expect(open).toHaveBeenCalledWith("existing-install");
  expect(api.mock.calls.some(([action]) => action.action === "recipe")).toBe(false);
  unmount();
  expect(disposed).toHaveBeenCalledOnce();
  expect(close).not.toHaveBeenCalled();
});

test.each([false, true])(
  "GitHub CLI labels stay stable through sign-in, failure, retry and success (install: %s)",
  async (installing) => {
    const result: HostPreflight["result"] = {
      ok: true,
      facts: {
        ...facts,
        tools: [{ id: "gh", state: installing ? "missing" : "ready", signIn: "signed-out" }],
      },
    };
    const signedOut: HostsState = {
      ...initial,
      preflight: { ...preflight, result },
      hosts: [{ ...host, result, recipes: [{ tool: "gh", install: true, signIn: true }] }],
    };
    const device = vi
      .fn<NonNullable<SetupSource["githubSignIn"]>>()
      .mockResolvedValue({ phase: "waiting", code: "ABCD-1234", copied: true, opened: true });
    const { api } = await mount(signedOut, { githubSignIn: device });
    const label = () => screen.getByText(/^GitHub CLI sign-in/u).textContent;
    expect(screen.getByText("GitHub CLI", { exact: true })).toBeTruthy();
    if (!installing) expect(label()).toBe("GitHub CLI sign-in PRs");
    const name = installing ? "Install & sign in gh" : "Sign in gh";
    api.mockResolvedValue({ ...signedOut, recipeSession: "gh-1" });
    fireEvent.click(screen.getByRole("button", { name }));
    await screen.findByText("ABCD-1234");
    expect(label()).toBe("GitHub CLI sign-in PRs");
    expect(api).toHaveBeenCalledWith({
      action: "recipe",
      host: "worker",
      tool: "gh",
      operation: installing ? "install-sign-in" : "sign-in",
    });
    expect(screen.queryByText("Signed out", { exact: true })).toBeNull();
    expect(
      screen.getByText("Without a keyring, gh may store your token in plain text on this host."),
    ).toBeTruthy();
    api.mockResolvedValue(signedOut);
    device.mockResolvedValue({ phase: "failed", copied: false, opened: false, exitCode: 5 });
    await screen.findByText("Failed · Exit 5");
    expect(label()).toBe("GitHub CLI sign-in PRs");
    device.mockResolvedValue({ phase: "done", copied: true, opened: true, exitCode: 0 });
    api.mockImplementation((action) =>
      Promise.resolve(
        action.action === "recipe" ? { ...signedOut, recipeSession: "gh-2" } : initial,
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: "GitHub sign-in" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Sign in gh" })).toBeNull();
    });
    expect(label()).toBe("GitHub CLI sign-in PRs");
  },
);

test.each([false, true])(
  "reopening Hosts restores window-owned gh metadata (installing: %s)",
  async (installing) => {
    const device = vi
      .fn<NonNullable<SetupSource["githubSignIn"]>>()
      .mockResolvedValue({ phase: "waiting", code: "ABCD-1234", copied: true, opened: true });
    const restored: HostsState = {
      ...initial,
      preflight: {
        ...preflight,
        result: {
          ok: true,
          facts: { ...facts, tools: [{ id: "gh", state: "ready", signIn: "signed-out" }] },
        },
      },
    };
    await mount(restored, {
      githubSignIn: device,
      githubSignInSessions: () => new Map([["gh-restored", installing]]),
      installs: {
        sessions: () => new Map([["worker", "gh-restored"]]),
        hasSessions: () => true,
        running: () => Promise.resolve(true),
        close: () => Promise.resolve(),
        dispose: () => {},
      },
    });
    await screen.findByText("ABCD-1234");
    expect(device).toHaveBeenCalledWith("gh-restored", "read");
    expect(screen.getByRole("button", { name: "▸ Terminal" }).getAttribute("aria-expanded")).toBe(
      "false",
    );
  },
);

test.each([
  [{}, "0 of 0 ready"],
  [{ opencode: true, claude: false }, "0 of 1 ready"],
  [{ claude: true }, "1 of 1 ready"],
  [{ claude: true, opencode: true }, "1 of 2 ready"],
] as const)("host readiness counts only explicitly enabled agents %j", async (agents, text) => {
  const state = saved(initial);
  const hosts = vi.fn(() => Promise.resolve(state));
  const openAgents = vi.fn();
  render(
    <HostsSettings
      source={{ hosts }}
      headingRef={createRef()}
      agents={agents}
      openAgents={openAgents}
    />,
  );
  await screen.findByRole("region", { name: "worker" });
  expandHosts();
  expect(screen.getByText(text)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  expect(openAgents).toHaveBeenCalledExactlyOnceWith("worker");
});
test("unknown SSH keys offer only the host-specific trust action or copyable fallback", async () => {
  for (const supported of [true, false]) {
    const copyHost = vi.fn(() => Promise.resolve());
    const state: HostsState = {
      ...initial,
      hosts: [
        {
          ...host,
          hostKeyTrust: supported ? "askpass" : "manual",
          result: {
            ok: false,
            reason: "unreachable",
            connection: {
              ssh: { state: "fail", reason: "host-key-unknown" },
              platform: { state: "not-checked" },
              artifact: { state: "not-checked" },
            },
          },
        },
      ],
    };
    const api = vi.fn(() => Promise.resolve(state));
    const view = render(
      <HostsSettings source={{ hosts: api, copyHost }} headingRef={createRef()} />,
    );
    await screen.findByRole("region", { name: "worker" });
    expandHosts();
    await screen.findAllByText("Host key not trusted");
    if (supported) {
      fireEvent.click(screen.getByRole("button", { name: "Trust host key…" }));
      await waitFor(() => {
        expect(api).toHaveBeenCalledWith({ action: "trust-host-key", host: "worker" });
      });
    } else {
      expect(screen.queryByRole("button", { name: "Trust host key…" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Copy SSH command" }));
      expect(copyHost).toHaveBeenCalledWith({ kind: "copy-host-ssh-command", host: "worker" });
    }
    view.unmount();
    expect(api).toHaveBeenCalledWith({ action: "cancel-trust" });
  }
});

test.each(["host-key-unknown", "host-key-changed", "login-rejected", "unreachable"] as const)(
  "SSH and origin rows present %s with the appropriate status shape and tone",
  async (reason) => {
    const check = { state: "fail" as const, reason };
    const result = { ok: false as const, reason: "unreachable" as const };
    await mount({
      ...initial,
      hosts: [
        {
          ...host,
          result,
          ...(reason === "host-key-changed"
            ? { hostKeyTrustFailure: "trust-not-eligible" as const }
            : {}),
        },
      ],
      preflight: {
        ...preflight,
        ssh: check,
        result,
        repositories: [{ repository: "/local/project", origin: check, checkout: result }],
      },
    });
    const card = screen.getByRole("region", { name: "worker" });
    for (const name of reason === "host-key-unknown" ? ["SSH"] : ["SSH", "GitHub"]) {
      const row = within(card).getByText(name, { exact: true }).closest(".host-check-row");
      const status = row?.querySelector(".host-status");
      if (name === "GitHub") {
        expect(status?.classList.contains("host-neutral")).toBe(true);
        expect(status?.textContent).toContain("Not checked");
        continue;
      }
      expect(
        status?.classList.contains(reason === "host-key-unknown" ? "host-need" : "host-fail"),
      ).toBe(true);
      if (reason === "host-key-changed")
        expect(status?.textContent).toContain("Unable to trust host key · trust-not-eligible");
      expect(status?.querySelector(".host-symbol")?.textContent).toBe(
        reason === "host-key-unknown" ? "" : "×",
      );
      expect(status?.textContent).toContain(
        reason === "host-key-unknown"
          ? "Host key not trusted"
          : reason === "host-key-changed"
            ? "Host key changed"
            : reason === "login-rejected"
              ? "Login rejected"
              : "Host unreachable",
      );
    }
  },
);

test.each([
  { action: "add", reason: "host-key-unknown", tone: "need", marker: "" },
  { action: "add", reason: "host-key-changed", tone: "fail", marker: "×" },
  { action: "change-folder", reason: "host-key-unknown", tone: "need", marker: "" },
  { action: "change-folder", reason: "host-key-changed", tone: "fail", marker: "×" },
] as const)(
  "$action alerts retain the status tone for $reason",
  async ({ action, reason, tone, marker }) => {
    const initialState = action === "add" ? { hosts: [], locations: [] } : initial;
    const { api } = await mount(initialState);
    if (action === "add") await screen.findByText("No hosts");
    api.mockResolvedValue({ ...saved(initialState), result: { ok: false, reason } });
    if (action === "add") {
      fireEvent.click(screen.getByRole("button", { name: "Add host" }));
      fireEvent.change(screen.getByLabelText("SSH host"), { target: { value: "worker" } });
      fireEvent.click(screen.getByRole("button", { name: "Add host" }));
    } else {
      fireEvent.click(screen.getByRole("button", { name: "Change folder" }));
      fireEvent.change(screen.getByLabelText("Code folder"), { target: { value: "~/new" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    }
    const alert = await screen.findByRole("alert");
    expect(alert.querySelector(".host-status")?.classList.contains(`host-${tone}`)).toBe(true);
    expect(alert.querySelector(".host-symbol")?.textContent).toBe(marker);
  },
);

test("untrusted hosts hide dependent checks and stale failures until acceptance completes the first check", async () => {
  const failed = { ok: false as const, reason: "artifact-unavailable" as const };
  const state = saved({
    ...initial,
    hosts: [{ ...host, result: failed, hostKeyTrust: "askpass" }],
    preflight: {
      ...preflight,
      ssh: { state: "fail", reason: "host-key-unknown" },
      artifact: { state: "fail", reason: "artifact-unavailable" },
      result: failed,
      repositories: [
        {
          repository: "/local/project",
          originEndpoint: projectEndpoint,
          origin: { state: "fail", reason: "origin-unavailable" },
          checkout: failed,
        },
      ],
    },
  });
  const failedTrust: HostsState = {
    ...state,
    hosts: state.hosts.map((entry) => ({ ...entry, hostKeyTrustFailure: "dialog-unavailable" })),
  };
  const trust = vi
    .fn<() => Promise<HostsState>>()
    .mockResolvedValueOnce(failedTrust)
    .mockResolvedValue(saved(initial));
  const api = vi.fn((action: HostsAction) =>
    action.action === "trust-host-key" ? trust() : Promise.resolve(state),
  );
  render(<HostsSettings source={{ hosts: api }} headingRef={createRef()} />);
  const card = await screen.findByRole("region", { name: "worker" });
  await screen.findAllByText("Host key not trusted");
  expect(card.querySelectorAll(".host-check-row")).toHaveLength(1);
  for (const text of [
    "Platform",
    "Remote daemon",
    "Code folder",
    "git",
    "GitHub CLI",
    "Agents",
    "GitHub",
    "Checked out repositories",
    "Host facts",
  ]) {
    expect(within(card).queryByText(text, { exact: true })).toBeNull();
  }
  expect(card.querySelector(".host-footer")).toBeNull();
  expect(within(card).getByRole("button", { name: "Remove" })).toBeTruthy();
  expect(within(card).queryByRole("region", { name: "Host check output" })).toBeNull();
  fireEvent.click(within(card).getByRole("button", { name: "Trust host key…" }));
  const failure = await within(card).findByText("Unable to trust host key · dialog-unavailable");
  const ssh = failure.closest(".host-check-row");
  expect(ssh?.textContent).toContain("Host key not trusted");
  expect(ssh?.querySelector(".host-status")?.classList.contains("host-need")).toBe(true);
  expect(failure.classList.contains("host-fail")).toBe(true);
  expect(card.querySelectorAll(".host-check-row")).toHaveLength(1);
  fireEvent.click(within(card).getByRole("button", { name: "Trust host key…" }));
  await within(card).findByText("Pass · Host key trusted");
  for (const text of [
    "Platform",
    "Remote daemon",
    "Code folder",
    "git",
    "GitHub CLI",
    "Agents",
    "Host facts",
  ]) {
    expect(within(card).getByText(text, { exact: true })).toBeTruthy();
  }
  expect(card.querySelector(".host-footer")).toBeTruthy();
});

test("sealed build omission is announced once on opening Hosts, including saved ready hosts", async () => {
  const { api } = await mount({ ...initial, remoteHostsAvailable: false });
  expect(screen.getAllByText("This build has no remote host support")).toHaveLength(1);
  expect(screen.getAllByText("Unavailable in this build").length).toBeGreaterThan(0);
  expect(screen.queryByText("Needs you")).toBeNull();
  expect(screen.queryByText("SSH ✓")).toBeNull();
  expect(api.mock.calls.map(([action]) => action.action)).toEqual(["list"]);
});

test("recovered connection stays neutral until dependent capabilities are checked", async () => {
  const unobserved: HostFacts = { ...facts, folder: { state: "not-checked" }, agents: [] };
  delete unobserved.tools;
  delete unobserved.requirements;
  const recovered: HostPreflight = {
    ...preflight,
    result: { ok: true, facts: unobserved },
    repositories: preflight.repositories.map((repo) => ({
      ...repo,
      origin: { state: "not-checked" },
      checkout: { ok: true, facts: unobserved },
    })),
  };
  await mount({ ...initial, preflight: recovered });
  expect(screen.queryByText("Needs you", { exact: true })).toBeNull();
  expect(screen.queryByText("Ready", { exact: true })).toBeNull();
  expect(screen.queryByText("Host unreachable", { exact: true })).toBeNull();
  const card = screen.getByRole("region", { name: "worker" });
  for (const name of ["Code folder", "git / gh", "Agents"]) {
    const label = within(card)
      .getAllByText(name, { exact: true })
      .find((element) => element.closest(".host-check-row"));
    expect(label?.closest(".host-check-row")?.textContent).toContain("Not checked");
  }
});

test("simultaneous host checks show their own progress and completing one retains the other", async () => {
  const state: HostsState = { hosts: [host, { ...host, host: "second" }], locations: [] };
  const held = new Map<string, (state: HostsState) => void>();
  const progress: readonly HostCheckProgress[] = [
    {
      host: "worker",
      phase: "origin",
      repository: "/local/first",
      repositories: [{ repository: "/local/first" }],
    },
    {
      host: "second",
      phase: "checkout",
      repository: "/local/next",
      repositories: [{ repository: "/local/next" }],
    },
  ];
  const api = vi.fn((action: HostsAction) =>
    action.action === "preflight"
      ? new Promise<HostsState>((resolve) => held.set(action.host, resolve))
      : Promise.resolve(action.action === "progress" ? { ...state, progress } : state),
  );
  const view = render(<HostsSettings source={{ hosts: api }} headingRef={createRef()} />);
  await screen.findByRole("region", { name: "second" });
  expandHosts();
  for (const name of ["worker", "second"])
    fireEvent.click(
      within(screen.getByRole("region", { name })).getByRole("button", {
        name: "Check capabilities",
      }),
    );
  await screen.findByText("Checking Git access · first (1 of 1)");
  await screen.findByText("Checking checkout · next (1 of 1)");
  act(() => {
    held.get("worker")?.(state);
  });
  await waitFor(() => {
    expect(
      within(screen.getByRole("region", { name: "worker" })).queryByText(
        "Checking Git access · first (1 of 1)",
      ),
    ).toBeNull();
  });
  expect(screen.getByText("Checking checkout · next (1 of 1)")).toBeTruthy();
  act(() => {
    held.get("second")?.(state);
  });
  await waitFor(() => {
    expect(view.container.querySelector(".host-throbber")).toBeNull();
  });
});

test("a suggestion requires Test for the current fields and an explicit Add click", async () => {
  const suggestion = {
    hostSuggestion: () => Promise.resolve({ host: "worker", codeFolder: "~/code" }),
    hostResult: vi.fn(() => Promise.resolve()),
  };
  const hosts = vi.fn(
    (action: HostsAction): Promise<HostsState> =>
      Promise.resolve(
        action.action === "add" || action.action === "preflight"
          ? initial
          : {
              hosts: [],
              locations: [],
              ...(action.action === "test" ? { result: host.result } : {}),
            },
      ),
  );
  render(<HostsSettings source={{ hosts, suggestion }} headingRef={createRef()} />);
  const field = await screen.findByLabelText("SSH host");
  expect(field.getAttribute("value")).toBe("worker");
  const add = () => screen.getByRole<HTMLButtonElement>("button", { name: "Add host" });
  expect(add().disabled).toBe(true);
  expect(hosts.mock.calls.map(([a]) => a.action)).toEqual(["list"]);
  fireEvent.click(screen.getByText("Test"));
  await screen.findByText("Test passed");
  expect(hosts).toHaveBeenCalledWith({ action: "test", host: "worker", codeFolder: "~/code" });
  fireEvent.change(screen.getByLabelText("Code folder"), { target: { value: "~/new" } });
  expect(add().disabled).toBe(true);
  fireEvent.click(screen.getByText("Test"));
  await screen.findByText("Test passed");
  fireEvent.submit(field.closest("form") ?? field);
  expect(hosts.mock.calls.some(([a]) => a.action === "add")).toBe(false);
  expect(suggestion.hostResult).not.toHaveBeenCalled();
  fireEvent.click(add());
  await screen.findByRole("region", { name: "worker" });
  expect(suggestion.hostResult).not.toHaveBeenCalled();
  expect(hosts).toHaveBeenCalledWith({ action: "add", host: "worker", codeFolder: "~/new" });
});
test.each(["cancelled", "failed"] as const)("a %s suggestion never enrolls", async (code) => {
  const suggestion = {
    hostSuggestion: () => Promise.resolve({ host: "worker", codeFolder: "~/code" }),
    hostResult: vi.fn(() => Promise.resolve()),
  };
  const hosts = vi.fn((action: HostsAction): Promise<HostsState> => {
    if (action.action === "test") return Promise.reject(Error("private SSH output"));
    return Promise.resolve({ hosts: [], locations: [] });
  });
  render(<HostsSettings source={{ hosts, suggestion }} headingRef={createRef()} />);
  fireEvent.click(await screen.findByText(code === "cancelled" ? "Cancel" : "Test"));
  await waitFor(() => {
    expect(suggestion.hostResult).toHaveBeenCalledWith(code);
  });
  expect(hosts.mock.calls.some(([a]) => a.action === "add")).toBe(false);
  expect(screen.queryByText("private SSH output")).toBeNull();
});

test.each(["load", "inspection", "add"])(
  "a suggestion handles %s failure without leaking details",
  async (stage) => {
    const suggestion = {
      hostSuggestion: () =>
        stage === "load"
          ? Promise.reject(Error("private"))
          : Promise.resolve({ host: "worker", codeFolder: "~/code" }),
      hostResult: vi.fn(() => Promise.resolve()),
    };
    const hosts = vi.fn((action: HostsAction): Promise<HostsState> => {
      if (action.action === "add") return Promise.reject(Error("private"));
      if (action.action === "test")
        return Promise.resolve({
          hosts: [],
          locations: [],
          result: stage === "inspection" ? { ok: false, reason: "folder-refused" } : host.result,
        });
      return Promise.resolve({ hosts: [], locations: [] });
    });
    render(<HostsSettings source={{ hosts, suggestion }} headingRef={createRef()} />);
    if (stage === "load") {
      await screen.findByRole("button", { name: "Add host" });
      expect(screen.queryByLabelText("SSH host")).toBeNull();
    } else {
      fireEvent.click(await screen.findByText("Test"));
      if (stage === "add") {
        await screen.findByText("Test passed");
        fireEvent.click(screen.getByRole("button", { name: "Add host" }));
      }
      await screen.findByText(
        stage === "inspection" ? "Code folder unavailable" : "Unable to add host",
      );
    }
    expect(suggestion.hostResult).toHaveBeenCalledExactlyOnceWith("failed");
    expect(screen.queryByText("private")).toBeNull();
  },
);
