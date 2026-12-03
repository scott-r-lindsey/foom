// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { EnvironmentApi, EnvironmentState } from "../../../../src/shared/environment";
import {
  EnvironmentSettings,
  flushEnvironmentEdits,
} from "../../../../src/renderer/preflight/environment-settings";

afterEach(cleanup);

function state(lists: Partial<EnvironmentState["lists"]> = {}, extra = {}): EnvironmentState {
  return {
    lists: { all: [], claude: [], codex: [], agy: [], ...lists },
    windows: false,
    secrets: true,
    ...extra,
  };
}
const corp = state({
  all: [
    { name: "HTTPS_PROXY", value: "http://proxy:8080", secret: false },
    { name: "PATH", value: "/opt/bin", secret: false },
  ],
  claude: [{ name: "HTTPS_PROXY", value: null, secret: true }],
});

function source(initial = corp, onAgents?: () => void) {
  const api = {
    environmentState: vi.fn<EnvironmentApi["environmentState"]>().mockResolvedValue(initial),
    saveEnvironment: vi.fn<EnvironmentApi["saveEnvironment"]>().mockResolvedValue(initial),
    removeEnvironment: vi.fn<EnvironmentApi["removeEnvironment"]>().mockResolvedValue(initial),
    readShellEnvironment: vi.fn<EnvironmentApi["readShellEnvironment"]>().mockResolvedValue([]),
    importEnvironment: vi.fn<EnvironmentApi["importEnvironment"]>().mockResolvedValue(initial),
  };
  render(
    <EnvironmentSettings
      source={api}
      {...(onAgents ? { onAgents } : {})}
      headingRef={null}
      scopes={["all", "claude", "codex", "agy"]}
    />,
  );
  return api;
}
const row = (scope: string, name: string) =>
  within(screen.getByRole("region", { name: scope })).getByRole("group", { name });

test("shows lists with masked secrets, overrides, PATH prepending and the loopback entries", async () => {
  source();
  const claude = await screen.findByRole("region", { name: "Claude Code" });
  expect(within(claude).getByLabelText("Saved secret").textContent).toBe("••••••••");
  expect(within(claude).getByText("overrides all")).toBeTruthy();
  expect(within(claude).getByRole("button", { name: "Secret" })).toHaveProperty("disabled", true);
  expect(within(row("All sessions", "PATH")).getByText(":$PATH")).toBeTruthy();
  const added = within(screen.getByRole("region", { name: "All sessions" })).getByLabelText(
    "Added by Foom",
  );
  expect(added.textContent).toBe("NO_PROXYlocalhost,127.0.0.1,::1");
  expect(screen.queryByText(/hunter/)).toBeNull();
});

test("a new valid row saves when focus leaves it; invalid rows show reasons and stay local", async () => {
  const api = source(state());
  const blank = await screen.findByLabelText("New Codex variable name");
  fireEvent.change(blank, { target: { value: "CODEX HOME" } });
  const group = row("Codex", "CODEXHOME");
  fireEvent.change(within(group).getByLabelText("CODEXHOME value"), {
    target: { value: "/home/me/.codex" },
  });
  fireEvent.focusOut(within(group).getByLabelText("CODEXHOME value"), {
    relatedTarget: document.body,
  });
  await waitFor(() => {
    expect(api.saveEnvironment).toHaveBeenCalledExactlyOnceWith({
      scope: "codex",
      previous: null,
      name: "CODEXHOME",
      value: "/home/me/.codex",
      secret: false,
    });
  });
  expect(screen.getByRole("status").textContent).toBe("Saved for new sessions");
  fireEvent.change(screen.getByLabelText("New All sessions variable name"), {
    target: { value: "LD_PRELOAD" },
  });
  const refused = row("All sessions", "LD_PRELOAD");
  expect(within(refused).getByRole("alert").textContent).toBe(
    "LD_PRELOAD can't be set: it loads code into every process",
  );
  fireEvent.focusOut(within(refused).getByLabelText("Variable name"), {
    relatedTarget: document.body,
  });
  expect(api.saveEnvironment).toHaveBeenCalledOnce();
  fireEvent.click(within(refused).getByRole("button", { name: "Remove LD_PRELOAD" }));
  expect(screen.queryByRole("group", { name: "LD_PRELOAD" })).toBeNull();
});

test("credentials in a URL force Secret; main's refusal is shown on the row", async () => {
  const api = source();
  api.saveEnvironment.mockRejectedValueOnce(
    new Error("Error invoking remote method 'environment:save': Error: Refused by main"),
  );
  await screen.findByRole("region", { name: "Codex" });
  fireEvent.change(screen.getByLabelText("New Codex variable name"), {
    target: { value: "HTTPS_PROXY" },
  });
  const group = row("Codex", "HTTPS_PROXY");
  const value = within(group).getByLabelText("HTTPS_PROXY value");
  fireEvent.change(value, { target: { value: "http://sam:hunter2@proxy:3128" } });
  expect(value).toHaveProperty("type", "password");
  const secret = within(group).getByRole("button", { name: "Secret" });
  expect(secret.getAttribute("aria-pressed")).toBe("true");
  expect(secret).toHaveProperty("disabled", true);
  fireEvent.focusOut(value, { relatedTarget: document.body });
  await waitFor(() => {
    expect(within(group).getByRole("alert").textContent).toBe("Unable to update settings.");
  });
  expect(api.saveEnvironment).toHaveBeenCalledWith(
    expect.objectContaining({ name: "HTTPS_PROXY", secret: true }),
  );
});

test("secret toggles save at once; Replace and remove use main without reading values", async () => {
  const api = source();
  const path = await waitFor(() => row("All sessions", "PATH"));
  fireEvent.click(within(path).getByRole("button", { name: "Secret" }));
  await waitFor(() => {
    expect(api.saveEnvironment).toHaveBeenCalledWith({
      scope: "all",
      previous: "PATH",
      name: "PATH",
      value: "/opt/bin",
      secret: true,
    });
  });
  const claude = row("Claude Code", "HTTPS_PROXY");
  fireEvent.click(within(claude).getByRole("button", { name: "Replace" }));
  expect(within(claude).getByLabelText("HTTPS_PROXY value")).toHaveProperty("value", "");
  fireEvent.click(within(claude).getByRole("button", { name: "Remove HTTPS_PROXY" }));
  await waitFor(() => {
    expect(api.removeEnvironment).toHaveBeenCalledWith("claude", "HTTPS_PROXY");
  });
});

test("another row's autosave keeps the focused row mounted", async () => {
  const api = source();
  const path = await waitFor(() => row("All sessions", "PATH"));
  const proxy = row("All sessions", "HTTPS_PROXY");
  const input = within(proxy).getByLabelText("HTTPS_PROXY value");
  fireEvent.change(input, { target: { value: "http://other:1" } });
  fireEvent.focusOut(input, { relatedTarget: document.body });
  await waitFor(() => {
    expect(api.saveEnvironment).toHaveBeenCalledOnce();
  });
  expect(row("All sessions", "PATH")).toBe(path);
});

test("a save's reply keeps edits made to that row while it was in flight", async () => {
  const api = source();
  let reply = (_state: EnvironmentState) => {};
  api.saveEnvironment.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        reply = resolve;
      }),
  );
  const proxy = await waitFor(() => row("All sessions", "HTTPS_PROXY"));
  const input = within(proxy).getByLabelText("HTTPS_PROXY value");
  fireEvent.change(input, { target: { value: "http://first:1" } });
  fireEvent.focusOut(input, { relatedTarget: document.body });
  fireEvent.change(input, { target: { value: "http://newer:2" } });
  const first = state({
    all: [
      { name: "HTTPS_PROXY", value: "http://first:1", secret: false },
      { name: "PATH", value: "/opt/bin", secret: false },
    ],
  });
  await act(async () => {
    reply(first);
    await Promise.resolve();
  });
  expect(input).toHaveProperty("value", "http://newer:2");
  api.saveEnvironment.mockResolvedValueOnce(first);
  fireEvent.focusOut(input, { relatedTarget: document.body });
  await waitFor(() => {
    expect(api.saveEnvironment).toHaveBeenLastCalledWith({
      scope: "all",
      previous: "HTTPS_PROXY",
      name: "HTTPS_PROXY",
      value: "http://newer:2",
      secret: false,
    });
  });
});

test("a second blur uses the revision acknowledged by the first save", async () => {
  const snapshot = (value: string, revision: number) =>
    state({ all: [{ name: "PATH", value, revision, secret: false }] });
  const api = source(snapshot("/initial", 1));
  const first = Promise.withResolvers<EnvironmentState>();
  api.saveEnvironment
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(snapshot("/second", 3));
  const input = await screen.findByLabelText("PATH value");
  fireEvent.change(input, { target: { value: "/first" } });
  fireEvent.focusOut(input, { relatedTarget: document.body });
  fireEvent.change(input, { target: { value: "/second" } });
  fireEvent.focusOut(input, { relatedTarget: document.body });
  expect(api.saveEnvironment).toHaveBeenCalledOnce();
  await act(async () => {
    const flushed = flushEnvironmentEdits();
    first.resolve(snapshot("/first", 2));
    await flushed;
  });
  expect(api.saveEnvironment).toHaveBeenLastCalledWith({
    scope: "all",
    previous: "PATH",
    revision: 2,
    name: "PATH",
    value: "/second",
    secret: false,
  });
  expect(input).toHaveProperty("value", "/second");
});

test("import offers main's candidates and adds only the picked ones", async () => {
  const api = source(state({ all: [{ name: "NO_PROXY", value: ".corp", secret: false }] }));
  api.readShellEnvironment.mockResolvedValue([
    { name: "HTTPS_PROXY", display: "http://me:••••@proxy", status: "new" },
    { name: "NO_PROXY", display: ".corp", status: "same" },
    { name: "SSL_CERT_FILE", display: "/certs/a.pem", status: "new" },
  ]);
  fireEvent.click(await screen.findByRole("button", { name: "Import from login shell" }));
  const picker = await screen.findByRole("group", { name: "Import from login shell" });
  expect(within(picker).getByText("already set")).toBeTruthy();
  const boxes = within(picker).getAllByRole("checkbox");
  expect(boxes.map((box) => (box as HTMLInputElement).checked)).toEqual([true, false, true]);
  fireEvent.click(boxes[2] as HTMLElement);
  await act(async () => {
    fireEvent.click(within(picker).getByRole("button", { name: "Add selected" }));
    await Promise.resolve();
  });
  expect(api.importEnvironment).toHaveBeenCalledExactlyOnceWith(["HTTPS_PROXY"]);
  await waitFor(() => {
    expect(screen.queryByRole("group", { name: "Import from login shell" })).toBeNull();
  });
  api.readShellEnvironment.mockRejectedValueOnce(new Error("Unable to read the login shell"));
  fireEvent.click(screen.getByRole("button", { name: "Import from login shell" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Unable to update settings.");
});

test("a dirty proxy uses the imported revision and refreshes again if removal conflicts", async () => {
  const proxy = (value: string, revision: number) =>
    state({ all: [{ name: "HTTP_PROXY", value, secret: false, revision }] });
  const api = source(proxy("http://original.test", 1));
  api.readShellEnvironment.mockResolvedValue([
    { name: "HTTP_PROXY", display: "http://imported.test", status: "replaces" },
  ]);
  api.importEnvironment.mockResolvedValue(proxy("http://imported.test", 2));
  const field = await screen.findByLabelText("HTTP_PROXY value");
  fireEvent.change(field, { target: { value: "invalid proxy" } });
  fireEvent.click(screen.getByRole("button", { name: "Import from login shell" }));
  fireEvent.click(await screen.findByRole("checkbox", { name: /HTTP_PROXY/ }));
  fireEvent.click(screen.getByRole("button", { name: "Add selected" }));
  await waitFor(() => {
    expect(screen.queryByRole("group", { name: "Import from login shell" })).toBeNull();
  });
  expect(field).toHaveProperty("value", "invalid proxy");

  api.removeEnvironment.mockRejectedValueOnce(new Error("foom-error:settings-edit-conflict"));
  api.environmentState.mockResolvedValue(proxy("http://latest.test", 3));
  const remove = screen.getByRole("button", { name: "Remove HTTP_PROXY" });
  fireEvent.click(remove);
  expect(api.removeEnvironment).toHaveBeenLastCalledWith("all", "HTTP_PROXY", 2);
  await screen.findByText(/Saved value: http:\/\/latest\.test/);
  expect(field).toHaveProperty("value", "invalid proxy");

  api.removeEnvironment.mockResolvedValueOnce(state());
  fireEvent.click(remove);
  expect(api.removeEnvironment).toHaveBeenLastCalledWith("all", "HTTP_PROXY", 3);
  await waitFor(() => {
    expect(screen.queryByLabelText("HTTP_PROXY value")).toBeNull();
  });
});

test("reports a failed load and refuses secrets without a keychain", async () => {
  const api = {
    environmentState: vi.fn().mockRejectedValue(new Error("Unavailable")),
  } as unknown as EnvironmentApi;
  render(
    <EnvironmentSettings
      source={api}
      headingRef={null}
      scopes={["all", "claude", "codex", "agy"]}
    />,
  );
  expect((await screen.findByRole("alert")).textContent).toBe("Unable to update settings.");
  cleanup();
  source(state({}, { secrets: false, windows: true }));
  fireEvent.change(await screen.findByLabelText("New All sessions variable name"), {
    target: { value: "Path" },
  });
  const group = row("All sessions", "Path");
  expect(within(group).getByText(";%PATH%")).toBeTruthy();
  expect(within(group).getByRole("button", { name: "Secret" })).toHaveProperty("disabled", true);
  fireEvent.change(screen.getByLabelText("New Codex variable name"), {
    target: { value: "TOKEN_URL" },
  });
  const token = row("Codex", "TOKEN_URL");
  fireEvent.change(within(token).getByLabelText("TOKEN_URL value"), {
    target: { value: "http://u:p@h" },
  });
  expect(within(token).getByRole("alert").textContent).toContain("keychain");
});

test("an agent card edits a manifest-only scope with inherited overrides and no global import", async () => {
  const initial = state({ all: [{ name: "REGION", value: "global", secret: false }] });
  const api = {
    environmentState: vi.fn(() => Promise.resolve(initial)),
    saveEnvironment: vi.fn(() =>
      Promise.resolve(
        state({ ...initial.lists, fixture: [{ name: "REGION", value: "local", secret: false }] }),
      ),
    ),
    removeEnvironment: vi.fn(() => Promise.resolve(initial)),
    readShellEnvironment: vi.fn(() => Promise.resolve([])),
    importEnvironment: vi.fn(() => Promise.resolve(initial)),
  };
  render(<EnvironmentSettings source={api} scope="fixture" label="Fixture" />);
  fireEvent.change(await screen.findByLabelText("New Fixture variable name"), {
    target: { value: "REGION" },
  });
  const region = screen.getByRole("region", { name: "Fixture environment" });
  expect(within(region).getByText("overrides all")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("REGION value"), { target: { value: "local" } });
  fireEvent.focusOut(screen.getByLabelText("REGION value"), { relatedTarget: document.body });
  await waitFor(() => {
    expect(api.saveEnvironment).toHaveBeenCalledWith({
      scope: "fixture",
      previous: null,
      name: "REGION",
      value: "local",
      secret: false,
    });
  });
  expect(screen.queryByRole("button", { name: "Import from login shell" })).toBeNull();
  expect(screen.queryByRole("heading", { name: "Environment" })).toBeNull();
  expect(await screen.findByText("Saved for new sessions")).toBeTruthy();
});

test("a plugin scope without a display label falls back to its provider ID", async () => {
  const initial = state();
  const api = {
    environmentState: () => Promise.resolve(initial),
    saveEnvironment: () => Promise.resolve(initial),
    removeEnvironment: () => Promise.resolve(initial),
    readShellEnvironment: () => Promise.resolve([]),
    importEnvironment: () => Promise.resolve(initial),
  };
  const view = render(<EnvironmentSettings source={api} scope="fixture" />);
  expect(await screen.findByRole("region", { name: "fixture environment" })).toBeTruthy();
  expect(screen.getByLabelText("New fixture variable name")).toBeTruthy();
  view.rerender(<EnvironmentSettings source={api} scopes={["fixture"]} />);
  expect(await screen.findByRole("heading", { name: "Environment" })).toBeTruthy();
  expect(screen.getByRole("region", { name: "fixture" })).toBeTruthy();
});

test("the global context links to agent settings", async () => {
  const onAgents = vi.fn();
  source(corp, onAgents);
  const link = await screen.findByRole("button", { name: "Agents" });
  expect(link.closest("p")?.textContent).toBe(
    "Added to every shell and agent Foom starts. Agent-specific variables are under Agents. Running sessions keep theirs.",
  );
  fireEvent.click(link);
  expect(onAgents).toHaveBeenCalledOnce();
});

test.each([false, true])(
  "a conflict keeps the draft and shows the saved value safely (secret=%s)",
  async (secret) => {
    const original = state({
      all: [{ name: "REGION", value: "west", secret: false, revision: 1 }],
    });
    const api = source(original);
    const current = state({
      all: [{ name: "REGION", value: secret ? null : "south", secret, revision: 2 }],
    });
    api.environmentState.mockResolvedValue(current);
    api.saveEnvironment.mockRejectedValueOnce(new Error("foom-error:settings-edit-conflict"));
    const field = await screen.findByLabelText("REGION value");
    expect(field).toHaveProperty("value", "west");
    fireEvent.change(field, { target: { value: "east" } });
    fireEvent.focusOut(field, { relatedTarget: document.body });
    expect((await screen.findByRole("alert")).textContent).toContain(
      secret ? "Saved value is secret." : "Saved value: south",
    );
    expect(field).toHaveProperty("value", "east");
    fireEvent.change(field, { target: { value: "north" } });
    fireEvent.focusOut(field, { relatedTarget: document.body });
    expect(api.saveEnvironment).toHaveBeenLastCalledWith({
      scope: "all",
      previous: "REGION",
      revision: 2,
      name: "REGION",
      value: "north",
      secret: false,
    });
  },
);
