import { Board } from "../../../../src/renderer/board/board-view";
import { createSampleSource } from "../../../../src/renderer/board/sample-board-source";
import { load, repository } from "./sidebar-view-fixtures";
import { Sidebar } from "../../../../src/renderer/board/sidebar-view";
import { boardRows } from "../../../fixtures/board";
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test } from "vitest";
import { emptySections, setup } from "./sidebar-view-fixtures";
beforeEach(() => {
  localStorage.clear();
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
});
afterEach(cleanup);

test("a name-only repository remains expandable without checkout inventory", () => {
  const source = createSampleSource([]);
  delete source.getSidebar;
  source.getRepositories = () => ["Empty repo"];
  const view = render(<Board source={source} />);
  fireEvent.click(view.getByRole("button", { name: "Collapse Empty repo" }));
  expect(view.getByRole("button", { name: "Expand Empty repo" })).toBeTruthy();
});

test("a preview opened from another checkout appears only in its document checkout", () => {
  const row = boardRows(0)[0];
  if (!row) throw new Error("Missing session fixture");
  const rows = [{ ...row, repositoryPath: "/foom", worktree: "/foom", branch: "main" }];
  const view = render(
    <Sidebar
      source={{ ...createSampleSource(rows), getSidebar: () => [repository] }}
      inactive={false}
      revealRef={{ current: undefined }}
      rows={rows}
      preferences={{ pins: [], expanded: {}, names: {} }}
      save={() => {}}
      selected={undefined}
      buttons={{ current: new Map() }}
      sidebar={{ current: null }}
      open={() => {}}
      focus={() => {}}
      command={() => Promise.resolve()}
      options={undefined}
      footer={null}
      previews={[
        {
          id: "a".repeat(32),
          kind: "html",
          network: false,
          repository: "/foom",
          worktree: "/tree",
          relativePath: "docs/report.html",
          openedBy: { terminalId: row.id, agent: "claude" },
        },
      ]}
    />,
  );
  const preview = { name: /HTML preview: docs\/report.html/ };
  expect(view.getAllByRole("treeitem", preview)).toHaveLength(1);
  expect(
    within(view.getByRole("treeitem", { name: "feature" })).getByRole("treeitem", preview),
  ).toBeTruthy();
  expect(
    within(view.getByRole("treeitem", { name: "Main checkout" })).queryByRole("treeitem", preview),
  ).toBeNull();
});

test("expanded empty Home, repository and worktrees explain that they are empty", async () => {
  const view = await emptySections();
  fireEvent.click(view.getByRole("button", { name: "Expand Empty repo" }));
  fireEvent.click(view.getByRole("button", { name: "Expand Foom" }));
  for (const name of ["Home shell", "Empty repo", "Main checkout", "feature"]) {
    const section = within(view.getByRole("treeitem", { name }));
    expect(section.getByText("Nothing here yet")).toBeTruthy();
    expect(section.queryByText("No matches")).toBeNull();
  }
  for (const name of ["Toggle home shells", "Collapse Empty repo", "Collapse Foom"])
    fireEvent.click(view.getByRole("button", { name }));
  expect(view.queryByText("Nothing here yet")).toBeNull();
});

test("filtering to empty repository or worktree names does not show unfiltered empty hints", async () => {
  const view = await emptySections();
  for (const name of ["Empty repo", "feature"]) {
    fireEvent.change(view.getByLabelText("Filter repositories and sessions"), {
      target: { value: name },
    });
    expect(view.getByRole("treeitem", { name })).toBeTruthy();
    expect(view.queryByText("Nothing here yet")).toBeNull();
    expect(view.queryByText("No matches")).toBeNull();
  }
});

test("filters reasons, highlights, clears hidden attention and pins in persisted order", async () => {
  const view = setup();
  await act(async () => {
    await Promise.resolve();
  });
  const input = view.getByLabelText("Filter repositories and sessions");
  fireEvent.change(input, { target: { value: "missing" } });
  expect(view.getByRole("button", { name: "1 hidden · needs you · Show" })).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "1 hidden · needs you · Show" }));
  fireEvent.change(input, { target: { value: "feature" } });
  expect(view.container.querySelector("mark")?.textContent).toBe("feature");
  fireEvent.click(view.getByRole("button", { name: "Clear filter" }));
  fireEvent.click(view.getByRole("button", { name: "Actions for Foom" }));
  expect(view.queryByRole("menuitem", { name: "Codex" })).toBeNull();
  expect(view.queryByRole("menuitem", { name: "Antigravity" })).toBeNull();
  fireEvent.click(view.getByRole("menuitem", { name: "Pin to top" }));
  expect(view.getByLabelText("Pinned")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Actions for Foom" }));
  fireEvent.click(view.getByRole("menuitem", { name: "Unpin" }));
  expect(view.queryByLabelText("Pinned")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Collapse Foom" }));
  expect(view.queryByRole("button", { name: "Actions for feature" })).toBeNull();
  expect(view.getByLabelText("Needs you")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Expand Foom" }));
  fireEvent.click(view.getByRole("button", { name: "Collapse feature" }));
  expect(view.container.querySelector(".board-list .board-row")).toBeNull();
  fireEvent.change(input, { target: { value: "yes" } });
  fireEvent.change(input, { target: { value: "feature" } });
  expect(view.container.querySelector(".board-row")).toBeTruthy();
});

test.each([true, false])(
  "checkout resume field parses locally, filters agents and cancels (%s)",
  async (main) => {
    const view = setup(main);
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(
      view.getByRole("button", {
        name: main ? "Actions for Main checkout" : "Actions for feature",
      }),
    );
    const item = view.getByRole("menuitem", { name: "Resume conversation…" });
    fireEvent.click(item);
    let input = view.getByLabelText("Conversation ID or resume command");
    fireEvent.change(input, { target: { value: "external-123" } });
    expect(view.getByRole("button", { name: "Claude Code" })).toBeTruthy();
    expect(view.queryByRole("button", { name: "Codex" })).toBeNull();
    expect(view.queryByRole("button", { name: "Antigravity" })).toBeNull();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(view.queryByLabelText("Conversation ID or resume command")).toBeNull();
    expect(document.activeElement).toBe(item);
    expect(view.command).not.toHaveBeenCalled();
    fireEvent.click(item);
    input = view.getByLabelText("Conversation ID or resume command");
    fireEvent.change(input, { target: { value: "claude -r external-123" } });
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
      await Promise.resolve();
    });
    expect(view.command).toHaveBeenCalledWith({
      kind: "resume-id",
      checkout: { repository: "/foom", worktree: main ? "/foom" : "/tree" },
      agent: "claude",
      id: "external-123",
    });
  },
);

test("the populated sidebar labels its repository add action", async () => {
  const view = setup();
  await act(async () => {
    await Promise.resolve();
  });
  const add = view.getByRole("button", { name: "Add repository" });
  expect(add.textContent).toBe("+ Add repo");
  fireEvent.click(add);
  expect(view.add).toHaveBeenCalledOnce();
});

test("the sidebar uses display preferences without changing repository command paths", async () => {
  const repository = { name: "foom", path: "/code/work/foom", worktrees: [] };
  const base = createSampleSource([]);
  const source = {
    ...base,
    getSidebar: () => [repository],
    worktrees: {
      load: async () => ({
        ...(await load()),
        codeFolder: "/code",
        showNestedRepositoryNames: true,
      }),
      addRepository: () => Promise.resolve(null),
      branches: () =>
        Promise.resolve({ head: "main", local: [], remote: null, remoteBranches: [] }),
      create: () => Promise.reject(Error("unused")),
      remove: () => Promise.resolve(false),
    },
  };
  const view = render(<Board source={source} />);
  await act(async () => {
    await Promise.resolve();
  });
  expect(view.getByRole("treeitem", { name: "work/foom" })).toBeTruthy();
  fireEvent.change(view.getByLabelText("Filter repositories and sessions"), {
    target: { value: "work/foom" },
  });
  expect(view.getByRole("treeitem", { name: "work/foom" })).toBeTruthy();
  expect(source.getSidebar()[0]?.path).toBe("/code/work/foom");
});

test.each([
  { removalFailed: false, host: undefined },
  { removalFailed: true, host: undefined },
  { removalFailed: false, host: "worker" },
  { removalFailed: true, host: "worker" },
])(
  "a broken checkout keeps its Clean up command and state (pending removal: $removalFailed, host: $host)",
  async ({ removalFailed, host }) => {
    const { source, command, base, ...view } = setup();
    const repositories = source.getSidebar?.() ?? [];
    source.getSidebar = () =>
      repositories.map((repo) => ({
        ...repo,
        worktrees: repo.worktrees.map((tree) =>
          tree.path === "/tree"
            ? {
                ...tree,
                prunable: true,
                removalFailed,
                ...(host ? { host } : {}),
              }
            : tree,
        ),
      }));
    // A source notification refreshes the inventory without launching anything.
    await act(async () => {
      base.update("a", { seen: true });
      await Promise.resolve();
    });
    fireEvent.click(view.getByRole("button", { name: "Actions for feature" }));
    expect(
      view.getAllByText(removalFailed ? "Removal failed — Clean up to retry" : "Broken checkout")
        .length,
    ).toBeGreaterThan(0);
    const checkout = within(view.getByRole("treeitem", { name: "feature" }));
    expect(checkout.queryByLabelText("Host: worker") !== null).toBe(Boolean(host));
    expect(view.getAllByRole("menuitem")).toHaveLength(1);
    // The existing fixture has a live session: cleanup must require closing it.
    expect(view.getByRole("menuitem", { name: "Clean up" }).hasAttribute("disabled")).toBe(true);
    expect(command).not.toHaveBeenCalled();
  },
);

test("remote checkout labels use profile nicknames and short-name fallback without changing keys", async () => {
  const { repository } = await import("./sidebar-view-fixtures");
  const base = createSampleSource([]);
  const remote = {
    ...repository,
    worktrees: repository.worktrees.map((tree) => ({ ...tree, host: "me@dozer.local" })),
  };
  const options = await load();
  const source = {
    ...base,
    getSidebar: () => [remote],
    worktrees: {
      load: () =>
        Promise.resolve({
          ...options,
          registeredHosts: [
            { host: "me@dozer.local", codeFolder: "~/code", nickname: "Build box" },
          ],
        }),
      addRepository: () => Promise.resolve(null),
      branches: () =>
        Promise.resolve({ head: "main", local: [], remote: null, remoteBranches: [] }),
      create: () => Promise.reject(new Error("unused")),
      remove: () => Promise.resolve(false),
    },
  };
  const view = render(<Board source={source} />);
  await act(async () => {
    await Promise.resolve();
  });
  expect(view.getByText("feature")).toBeTruthy();
  expect(view.getAllByLabelText("Host: Build box")).toHaveLength(2);
  cleanup();
  render(<Board source={{ ...base, getSidebar: () => [remote] }} />);
  expect(view.queryByLabelText("Host: worker")).toBeNull();
  expect(document.querySelectorAll('[aria-label="Host: dozer"]')).toHaveLength(2);
  expect(document.body.textContent).not.toContain("feature ·");
});
