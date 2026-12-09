import { renderWithErrors as render } from "../../../fixtures/render-with-errors";
// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ForgeReadinessRows } from "../../../../src/renderer/preflight/forge-readiness";
import { ForgesSettings } from "../../../../src/renderer/preflight/forges-settings";
import { Preflight } from "../../../../src/renderer/preflight/preflight-view";
import type { SettingsPatch } from "../../../../src/shared/setup";
import type { ReadinessReport } from "../../../../src/shared/readiness";
import type { ConfigStatus } from "../../../../src/shared/foom-config";
import type { SetupSource } from "../../../../src/renderer/preflight/setup-source.d";
import { setupState, report } from "../../../fixtures/setup";

afterEach(cleanup);
const catalog: ConfigStatus = {
  folder: "/config",
  available: true,
  pending: null,
  rejected: [],
  forgePlugins: [
    {
      id: "github",
      name: "Rejected GitHub",
      badge: "?",
      executables: [],
      file: "forges/github.json",
      reason: "$.id: reserved-id",
    },
    { id: "github", name: "GitHub", badge: "GH", executables: ["gh"] },
    {
      id: "custom",
      name: "Custom forge",
      badge: "CF",
      executables: ["fixture-gh"],
      file: "forges/custom.json",
    },
    {
      id: "broken",
      name: "Broken",
      badge: "?",
      executables: [],
      file: "forges/broken.json",
      reason: "$: invalid-manifest",
    },
  ],
};
function fixture(status: Promise<ConfigStatus> = Promise.resolve(catalog)) {
  let listener: ((value: ConfigStatus) => void) | undefined;
  const dispose = vi.fn();
  const source: SetupSource = {
    state: () => Promise.resolve(setupState()),
    save: () => Promise.resolve(setupState()),
    scanAgents: () => Promise.resolve(report()),
    changeAgyPlugin: () => Promise.resolve(report()),
    repositories: () => Promise.resolve([]),
    suggestions: () => Promise.resolve([]),
    scan: () => Promise.resolve(null),
    apply: () => Promise.resolve({ repositories: [], failures: [] }),
    subscribe: () => () => {},
    openThemesFolder: () => Promise.resolve(),
    config: {
      status: () => status,
      subscribe: (receive) => {
        listener = receive;
        return dispose;
      },
      openFolder: () => Promise.resolve(),
      decide: () => Promise.resolve(catalog),
    },
  };
  const props = {
    headingRef: { current: null },
    settings: setupState().settings,
    source,
    save: vi.fn(() => Promise.resolve()),
  };
  return {
    props,
    source,
    dispose,
    update: (value: ConfigStatus) => {
      listener?.(value);
    },
  };
}
test("cards show source and rejection, start copies off, and submit main-owned preferences", async () => {
  const f = fixture();
  render(<ForgesSettings {...f.props} />);
  const github = await screen.findByRole("region", { name: "GitHub" });
  expect(within(github).queryByRole("img")).toBeNull();
  expect(screen.queryByText("Plugin source")).toBeNull();
  expect(within(github).getByText("Readiness by host")).toBeTruthy();
  expect(within(github).getByRole("switch").hasAttribute("checked")).toBe(true);
  expect(screen.queryByRole("button", { name: /Duplicate|Approve/ })).toBeNull();
  const custom = screen.getByRole("region", { name: "Custom forge" });
  const icon = within(custom).getByRole("img", { name: "Foom config · forges/custom.json" });
  expect(icon.getAttribute("title")).toBe("Foom config · forges/custom.json");
  expect(within(custom).getByRole("textbox").hasAttribute("disabled")).toBe(true);
  expect(screen.getByText("$: invalid-manifest")).toBeTruthy();
  expect(
    within(screen.getByRole("region", { name: "Broken" }))
      .getByRole("switch")
      .hasAttribute("disabled"),
  ).toBe(true);
  fireEvent.click(within(custom).getByRole("switch"));
  await waitFor(() => {
    expect(f.props.save).toHaveBeenCalledWith({ forges: { github: true, custom: true } });
  });
  await waitFor(() => {
    expect(within(github).getByRole("switch").hasAttribute("disabled")).toBe(false);
  });
  fireEvent.click(within(github).getByRole("switch"));
  await waitFor(() => {
    expect(f.props.save).toHaveBeenCalledWith({ forges: { github: false } });
  });
  await waitFor(() => {
    expect(within(github).getByRole("textbox").hasAttribute("disabled")).toBe(false);
  });
  fireEvent.change(within(github).getByRole("textbox"), { target: { value: "git.example.org" } });
  fireEvent.click(within(github).getByRole("button", { name: "Assign host" }));
  await waitFor(() => {
    expect(f.props.save).toHaveBeenCalledWith({
      forgeHosts: { "github.com": "github", "git.example.org": "github" },
    });
  });
  await waitFor(() => {
    expect(
      within(github).getByRole("button", { name: "Remove github.com" }).hasAttribute("disabled"),
    ).toBe(false);
  });
  fireEvent.click(within(github).getByRole("button", { name: "Remove github.com" }));
  await waitFor(() => {
    expect(f.props.save).toHaveBeenCalledWith({ forgeHosts: {} });
  });
});
test("GitHub transport selection updates one bundled host at a time", async () => {
  const f = fixture();
  render(
    <ForgesSettings
      {...f.props}
      settings={
        setupState({
          forgeHosts: {
            "github.com": "github",
            "enterprise.example": "github",
            "custom.example": "custom",
          },
          githubTransports: { "enterprise.example": "cli" },
        }).settings
      }
    />,
  );
  const cloud = await screen.findByRole("combobox", { name: "GitHub transport for github.com" });
  expect(cloud).toHaveProperty("value", "auto");
  expect(
    screen.getByRole("combobox", { name: "GitHub transport for enterprise.example" }),
  ).toHaveProperty("value", "cli");
  expect(
    screen.queryByRole("combobox", { name: "GitHub transport for custom.example" }),
  ).toBeNull();
  fireEvent.change(cloud, { target: { value: "native" } });
  await waitFor(() => {
    expect(f.props.save).toHaveBeenCalledWith({
      githubTransports: { "github.com": "native", "enterprise.example": "cli" },
    });
  });
});
test("save failures display main's error; empty and invalid host input is submitted without renderer normalization", async () => {
  const f = fixture();
  f.props.save.mockRejectedValue(new Error("Use a lowercase DNS hostname"));
  render(<ForgesSettings {...f.props} />);
  const github = await screen.findByRole("region", { name: "GitHub" });
  fireEvent.click(within(github).getByRole("button", { name: "Assign host" }));
  await screen.findByRole("alert");
  expect(f.props.save).toHaveBeenCalledWith({
    forgeHosts: { "github.com": "github", "": "github" },
  });
  fireEvent.change(within(github).getByRole("textbox"), { target: { value: "HTTPS://Bad/" } });
  fireEvent.click(within(github).getByRole("button", { name: "Assign host" }));
  await waitFor(() => {
    expect(f.props.save).toHaveBeenCalledWith({
      forgeHosts: { "github.com": "github", "HTTPS://Bad/": "github" },
    });
  });
});
test("catalog subscriptions update cards, retain missing assignments and dispose on unmount", async () => {
  const f = fixture();
  f.props.settings.forgeHosts = { "git.example.org": "absent" };
  const view = render(<ForgesSettings {...f.props} />);
  await screen.findByRole("region", { name: "GitHub" });
  expect(screen.getByText("absent · Unavailable")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Remove git.example.org" }));
  await waitFor(() => {
    expect(f.props.save).toHaveBeenCalledWith({ forgeHosts: {} });
  });
  act(() => {
    f.update({ ...catalog, forgePlugins: [] });
  });
  expect(screen.queryByRole("region", { name: "GitHub" })).toBeNull();
  view.unmount();
  expect(f.dispose).toHaveBeenCalledOnce();
  act(() => {
    f.update(catalog);
  });
});
test("load errors surface and late completions after unmount are ignored", async () => {
  const failed = fixture(Promise.reject(new Error("Catalog unavailable")));
  render(<ForgesSettings {...failed.props} />);
  expect(await screen.findByText("Unable to load forge settings.")).toBeTruthy();
  cleanup();
  let resolve: ((value: ConfigStatus) => void) | undefined;
  const late = fixture(
    new Promise<ConfigStatus>((done) => {
      resolve = done;
    }),
  );
  const view = render(<ForgesSettings {...late.props} />);
  view.unmount();
  await act(() => {
    resolve?.(catalog);
    return Promise.resolve();
  });
  let reject: ((value: Error) => void) | undefined;
  const lateFailure = fixture(
    new Promise<ConfigStatus>((_, fail) => {
      reject = fail;
    }),
  );
  const failureView = render(<ForgesSettings {...lateFailure.props} />);
  failureView.unmount();
  await act(() => {
    reject?.(new Error("Late failure"));
    return Promise.resolve();
  });
});
test("works without a config source or optional catalog", async () => {
  const empty = { ...catalog };
  delete empty.forgePlugins;
  const f = fixture(Promise.resolve(empty));
  render(<ForgesSettings {...f.props} />);
  await act(() => Promise.resolve());
  cleanup();
  delete f.source.config;
  render(<ForgesSettings {...f.props} />);
  expect(screen.getByRole("heading", { name: "Forges" })).toBeTruthy();
});
test("Settings navigation reaches Forges and persists through the source coordinator", async () => {
  const f = fixture();
  const save = vi.fn((patch: SettingsPatch) => Promise.resolve(setupState(patch)));
  f.source.save = save;
  render(
    <Preflight
      source={f.source}
      initial={setupState()}
      onLaunched={() => {}}
      settingsMode
      onClose={() => {}}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Forges" }));
  const github = await screen.findByRole("region", { name: "GitHub" });
  fireEvent.click(within(github).getByRole("switch"));
  await waitFor(() => {
    expect(save).toHaveBeenCalledWith({ forges: { github: false } });
  });
  await waitFor(() => {
    expect(within(github).getByText("Turned off")).toBeTruthy();
  });
});

test("rejected definitions never display a valid manifest's host authority", async () => {
  const f = fixture();
  f.props.settings.forgeHosts = { "github.com": "github", "git.example.org": "broken" };
  render(<ForgesSettings {...f.props} />);
  const rejected = await screen.findByRole("region", { name: "Rejected GitHub" });
  expect(within(rejected).queryByText("github.com")).toBeNull();
  expect(screen.getAllByRole("button", { name: "Remove github.com" })).toHaveLength(1);
  expect(
    within(screen.getByRole("region", { name: "Broken" })).queryByText("git.example.org"),
  ).toBeNull();
  expect(screen.getByText("broken · Unavailable")).toBeTruthy();
});

test.each([true, false])(
  "config source icon does not toggle a forge that is %s",
  async (enabled) => {
    const f = fixture();
    const forges = { github: true, custom: enabled };
    render(<ForgesSettings {...f.props} settings={setupState({ forges }).settings} />);
    const card = await screen.findByRole("region", { name: "Custom forge" });
    const toggle = within(card).getByRole("switch");
    expect(toggle).toHaveProperty("checked", enabled);
    fireEvent.click(within(card).getByRole("img", { name: "Foom config · forges/custom.json" }));
    expect(toggle).toHaveProperty("checked", enabled);
    expect(f.props.save).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(f.props.save).toHaveBeenCalledExactlyOnceWith({
        forges: { ...forges, custom: !enabled },
      });
    });
  },
);

test("expired native GitLab readiness explains file-backed login and Auto until recovery", () => {
  const host = "gitlab.fixture.example";
  const expired: ReadinessReport = {
    git: "ready",
    platform: "linux",
    forges: [{ host, status: "reauthenticate" }],
  };
  const { rerender } = render(<ForgeReadinessRows report={expired} />);
  const attention = screen.getByText(/Re-authenticate to GitLab/u);
  expect(attention.getAttribute("data-attention")).toBe("true");
  expect(attention.textContent).toContain(
    "Native HTTPS needs a file-backed login. Auto uses glab.",
  );
  rerender(<ForgeReadinessRows report={{ ...expired, forges: [{ host, status: "ready" }] }} />);
  expect(screen.getByText("Ready")).toBeTruthy();
  expect(screen.queryByText(/Re-authenticate to GitLab/u)).toBeNull();
});

test.each([
  ["native-api-host", "Native HTTPS requires GitLab’s default API endpoint"],
  ["native-windows", "Native GitLab HTTPS is unavailable on Windows"],
] as const)("displays the native GitLab restriction %s", (status, label) => {
  render(
    <ForgeReadinessRows
      report={{ git: "ready", platform: "linux", forges: [{ host: "gitlab.example", status }] }}
    />,
  );
  expect(screen.getByText(label).getAttribute("data-attention")).toBe("true");
});
