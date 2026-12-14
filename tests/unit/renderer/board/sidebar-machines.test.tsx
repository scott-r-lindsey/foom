// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { SidebarMachineRow } from "../../../../src/renderer/board/sidebar-machine-row";

afterEach(cleanup);

test("machine menu uses host facts and launches human sessions with only a host and agent identifier", async () => {
  const command = vi.fn().mockResolvedValue(undefined);
  const machine = {
    host: "user@dozer.local",
    name: "dozer",
    available: true,
    agents: [{ id: "codex", name: "Codex" }],
  };
  const view = render(
    <SidebarMachineRow machine={machine} compact={false} command={command}>
      <span>Loose session</span>
    </SidebarMachineRow>,
  );
  fireEvent.click(view.getByRole("button", { name: "Actions for dozer" }));
  expect(view.getByRole("menuitem", { name: "New shell" })).toBeTruthy();
  expect(view.queryByRole("menuitem", { name: "New Claude Code" })).toBeNull();
  fireEvent.click(view.getByRole("menuitem", { name: "New Codex" }));
  await waitFor(() => {
    expect(command).toHaveBeenCalledWith({
      kind: "machine-launch",
      host: machine.host,
      run: "codex",
    });
  });
  await waitFor(() => {
    expect(view.queryByRole("menu")).toBeNull();
  });
  fireEvent.click(view.getByRole("button", { name: "dozer" }));
  fireEvent.click(view.getByRole("menuitem", { name: "New shell" }));
  await waitFor(() => {
    expect(command).toHaveBeenLastCalledWith({
      kind: "machine-launch",
      host: machine.host,
      run: "shell",
    });
  });
  await waitFor(() => {
    expect(view.queryByRole("menu")).toBeNull();
  });
  fireEvent.click(view.getByRole("button", { name: "dozer" }));
  fireEvent.click(view.getByRole("button", { name: "dozer" }));
  expect(view.queryByRole("menu")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Actions for dozer" }));
  fireEvent.click(view.getByRole("button", { name: "Actions for dozer" }));
  expect(view.queryByRole("menu")).toBeNull();
  view.rerender(
    <SidebarMachineRow machine={{ ...machine, available: false }} compact={false} command={command}>
      <span>Loose session</span>
    </SidebarMachineRow>,
  );
  expect(view.getByText("⊘ Unavailable")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "dozer · Unavailable" }));
  expect(view.queryByRole("menu")).toBeNull();
  expect(view.getByRole("button", { name: "Actions for dozer" }).hasAttribute("disabled")).toBe(
    true,
  );
  view.rerender(
    <SidebarMachineRow machine={machine} compact command={command}>
      <span>Loose session</span>
    </SidebarMachineRow>,
  );
  expect(view.queryByRole("button")).toBeNull();
  expect(view.getByText("Loose session")).toBeTruthy();
});

test("host chips name the host and report unavailability with a symbol and words", async () => {
  const { HostChip } = await import("../../../../src/renderer/board/sidebar-machine-row");
  const view = render(<HostChip machine={{ name: "dozer", available: true }} />);
  expect(view.getByLabelText("Host: dozer").textContent).toBe("dozer");
  expect(view.container.querySelector("svg")).toBeNull();
  view.rerender(<HostChip machine={{ name: "dozer", available: true }} icon />);
  expect(view.container.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
  view.rerender(<HostChip machine={{ name: "dozer", available: false }} icon />);
  expect(view.getByLabelText("dozer · Unavailable").textContent).toBe("⊘ Unavailable");
});

test("repository placement includes absent checkouts and preserves machine order", async () => {
  const { repositoryMachines } = await import("../../../../src/renderer/board/sidebar-model");
  const machines = [
    { host: null, name: "localhost", available: true, agents: [] },
    { host: "second", name: "second", available: false, agents: [], repositories: ["/repo"] },
    { host: "first", name: "first", available: true, agents: [], repositories: ["/repo"] },
    { host: "other", name: "other", available: true, agents: [] },
  ];
  expect(repositoryMachines([])).toEqual([]);
  expect(repositoryMachines(machines).map((machine) => machine.host)).toEqual([
    null,
    "second",
    "first",
    "other",
  ]);
});

test("repository machine choice stays beside the branch field and sends only the selected host", async () => {
  const { act } = await import("@testing-library/react");
  const { Board } = await import("../../../../src/renderer/board/board-view");
  const { setup } = await import("./sidebar-view-fixtures");
  localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  const view = setup();
  const repositories = view.source.getSidebar?.() ?? [];
  view.source.getSidebar = () =>
    repositories.map((repository) => ({
      ...repository,
      worktrees: repository.worktrees.map((tree) =>
        tree.path === "/tree" ? { ...tree, host: "worker" } : tree,
      ),
    }));
  view.source.getMachines = () => [
    { host: null, name: "localhost", available: true, agents: [] },
    {
      host: "worker",
      name: "worker",
      available: true,
      agents: [{ id: "claude", name: "Claude Code" }],
      repositories: ["/foom"],
    },
  ];
  view.rerender(<Board source={view.source} />);
  await act(async () => {
    await Promise.resolve();
  });
  fireEvent.click(view.getByRole("button", { name: "Actions for Foom" }));
  fireEvent.click(view.getByRole("menuitem", { name: "New worktree" }));
  fireEvent.click(view.getByRole("menuitem", { name: "worker" }));
  const field = view.getByLabelText("Branch for the new worktree");
  expect(view.queryByRole("menu", { name: "New worktree" })).toBeNull();
  expect(view.getByRole("menuitem", { name: "New worktree" }).getAttribute("aria-expanded")).toBe(
    "true",
  );
  expect(view.getAllByLabelText("Host: worker")).toHaveLength(2);
  fireEvent.change(field, { target: { value: "remote/new" } });
  await waitFor(() => {
    expect(view.getByText(/new, from origin default branch/)).toBeTruthy();
  });
  await act(async () => {
    fireEvent.keyDown(field, { key: "Enter" });
    await Promise.resolve();
  });
  expect(view.create).toHaveBeenCalledWith("/foom", "remote/new", "worker");
  fireEvent.click(view.getByRole("button", { name: "Actions for Foom" }));
  fireEvent.click(view.getByRole("menuitem", { name: "New agent" }));
  expect(view.getByRole("menuitem", { name: "localhost" }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(view.getByRole("menuitem", { name: "worker" }));
  fireEvent.click(view.getByRole("menuitem", { name: "Claude Code" }));
  await waitFor(() => {
    expect(view.command).toHaveBeenCalledWith({
      kind: "repository-launch",
      repository: "/foom",
      host: "worker",
      run: "claude",
    });
  });
  await waitFor(() => {
    expect(view.queryByRole("dialog")).toBeNull();
  });
  fireEvent.click(view.getByRole("button", { name: "Actions for feature" }));
  fireEvent.click(view.getByRole("menuitem", { name: "Claude Code" }));
  await waitFor(() => {
    expect(view.command).toHaveBeenCalledWith({
      kind: "launch",
      repository: "/foom",
      worktree: "/tree",
      run: "claude",
    });
  });
});

test("loose sessions belong to their machine while forgotten hosts remain reachable in the sidebar", async () => {
  const { act } = await import("@testing-library/react");
  const { Board } = await import("../../../../src/renderer/board/board-view");
  const { setup } = await import("./sidebar-view-fixtures");
  localStorage.clear();
  const view = setup();
  const original = view.source.getSnapshot()[0];
  if (!original) throw new Error("fixture row missing");
  const rows: (typeof original)[] = [
    {
      ...original,
      id: "local-machine",
      home: true,
      machine: true,
      placement: { kind: "local" },
      reason: "Local loose",
    },
    {
      ...original,
      id: "remote-machine",
      home: true,
      machine: true,
      placement: { kind: "remote", host: "worker" },
      reason: "Remote loose",
    },
    {
      ...original,
      id: "forgotten-machine",
      home: true,
      machine: true,
      placement: { kind: "remote", host: "forgotten" },
      reason: "Forgotten loose",
    },
  ];
  view.source.getSnapshot = () => rows;
  view.source.getMachines = () => [
    { host: null, name: "localhost", available: true, agents: [] },
    { host: "worker", name: "worker", available: true, agents: [] },
  ];
  view.rerender(<Board source={view.source} />);
  await act(async () => {
    await Promise.resolve();
  });
  expect(view.container.querySelectorAll(".machine-section .board-row")).toHaveLength(2);
  expect(view.container.querySelector('[data-drag-session="forgotten-machine"]')).toBeTruthy();
  fireEvent.change(view.getByLabelText("Filter repositories and sessions"), {
    target: { value: "Remote loose" },
  });
  expect(view.container.querySelectorAll(".machine-section .board-row")).toHaveLength(1);
  expect(view.container.querySelector('[data-drag-session="remote-machine"]')).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Collapse sidebar" }));
  expect(view.container.querySelectorAll(".machine-section .board-row")).toHaveLength(2);
});

test("machine launch dismisses its menu before a slow command completes", async () => {
  let finish = () => {};
  const command = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const view = render(
    <SidebarMachineRow
      machine={{ host: "dozer", name: "Dozer", available: true, agents: [] }}
      compact={false}
      command={command}
    >
      <span />
    </SidebarMachineRow>,
  );
  fireEvent.click(view.getByRole("button", { name: "Actions for Dozer" }));
  fireEvent.click(view.getByRole("menuitem", { name: "New shell" }));
  expect(view.queryByRole("menu")).toBeNull();
  expect(command).toHaveBeenCalledOnce();
  await act(async () => {
    finish();
    await Promise.resolve();
  });
});

test("single-machine home panel launches installed enabled agents and groups local home agents", async () => {
  const { Board } = await import("../../../../src/renderer/board/board-view");
  const { setup } = await import("./sidebar-view-fixtures");
  localStorage.clear();
  const view = setup();
  await act(async () => {
    await Promise.resolve();
  });
  fireEvent.click(view.getByRole("button", { name: "Actions for Home shell" }));
  expect(view.getByRole("menuitem", { name: "New shell" })).toBeTruthy();
  expect(view.queryByRole("menuitem", { name: "New Codex" })).toBeNull();
  expect(view.queryByRole("menuitem", { name: "New Antigravity" })).toBeNull();
  fireEvent.click(view.getByRole("menuitem", { name: "New Claude Code" }));
  await waitFor(() => {
    expect(view.command).toHaveBeenCalledWith({
      kind: "machine-launch",
      host: null,
      run: "claude",
    });
  });
  const original = view.source.getSnapshot()[0];
  if (!original) throw new Error("fixture row missing");
  const rows: (typeof original)[] = [
    { ...original, id: "home-agent", home: true, machine: true, placement: { kind: "local" } },
    {
      ...original,
      id: "remote-agent",
      home: true,
      machine: true,
      placement: { kind: "remote", host: "forgotten" },
    },
  ];
  view.source.getSnapshot = () => rows;
  view.rerender(<Board source={view.source} />);
  await waitFor(() => {
    expect(
      view.container.querySelector('[aria-label="Home shell"] [data-drag-session="home-agent"]'),
    ).toBeTruthy();
  });
  expect(
    view.container.querySelector('[aria-label="Home shell"] [data-drag-session="remote-agent"]'),
  ).toBeNull();
  expect(view.container.querySelectorAll('[data-drag-session="home-agent"]')).toHaveLength(1);
  view.source.getMachines = () => [
    {
      host: null,
      name: "localhost",
      available: true,
      agents: [{ id: "claude", name: "Claude Code" }],
    },
    { host: "worker", name: "worker", available: true, agents: [] },
  ];
  view.rerender(<Board source={view.source} />);
  expect(
    view.container.querySelector('[aria-label="Home shell"] [data-drag-session="home-agent"]'),
  ).toBeNull();
  expect(
    view.container.querySelector('.machine-section [data-drag-session="home-agent"]'),
  ).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Actions for Home shell" }));
  expect(view.queryByRole("menuitem", { name: "New Claude Code" })).toBeNull();
  expect(view.getByRole("menuitem", { name: "New shell" })).toBeTruthy();
});

test.each([
  { label: "New worktree", x: 310, left: 549 },
  { label: "New agent", x: 750, left: 506 },
])("$label anchors to its command and survives crossing a sibling", async ({ label, x, left }) => {
  const { Board } = await import("../../../../src/renderer/board/board-view");
  const { setup } = await import("./sidebar-view-fixtures");
  localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  const view = setup();
  view.source.getMachines = () => [
    {
      host: null,
      name: "localhost",
      available: true,
      agents: [{ id: "claude", name: "Claude Code" }],
    },
    { host: "worker", name: "worker", available: true, agents: [] },
  ];
  view.rerender(<Board source={view.source} />);
  await act(async () => {
    await Promise.resolve();
  });
  fireEvent.click(view.getByRole("button", { name: "Actions for Foom" }));
  const item = view.getByRole("menuitem", { name: label });
  const neighbor = view.getByRole("menuitem", {
    name: label === "New agent" ? "New worktree" : "New agent",
  });
  const column = view.getByRole("menu", { name: "Commands" });
  const body = column.parentElement;
  if (!body) throw new Error("Missing panel body");
  vi.useFakeTimers();
  try {
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(1024);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(240);
    vi.spyOn(body, "clientWidth", "get").mockReturnValue(700);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this === item ? new DOMRect(x, 120, 235, 34) : new DOMRect(left, 120, 240, 100);
    });
    fireEvent.pointerEnter(item);
    const menu = view.getByRole("menu", { name: label });
    expect(menu.style.left).toBe(String(left) + "px");
    expect(menu.style.top).toBe("120px");
    const direction = left > x ? 1 : -1;
    const cross = (sibling: HTMLElement) => {
      fireEvent.pointerMove(item, { clientX: x + 110, clientY: 150 });
      fireEvent.pointerLeave(item);
      fireEvent.pointerEnter(sibling, { clientX: x + 110 + direction * 20, clientY: 156 });
      expect(item.getAttribute("aria-expanded")).toBe("true");
    };
    const advance = () => {
      act(() => {
        vi.advanceTimersByTime(300);
      });
    };
    cross(neighbor);
    fireEvent.pointerLeave(neighbor);
    fireEvent.pointerEnter(menu);
    advance();
    expect(view.getByRole("menu", { name: label })).toBe(menu);
    item.focus();
    fireEvent.keyDown(item, { key: "ArrowRight" });
    const host = view.getByRole("menuitem", { name: "localhost" });
    expect(document.activeElement).toBe(host);
    if (label === "New agent") {
      cross(neighbor);
      fireEvent.keyDown(host, { key: "ArrowRight" });
      advance();
      expect(view.getByRole("menu", { name: label })).toBe(menu);
      const agent = view.getByRole("menuitem", { name: "Claude Code" });
      expect(document.activeElement).toBe(agent);
      fireEvent.keyDown(agent, { key: "ArrowLeft" });
      expect(document.activeElement).toBe(host);
    }
    fireEvent.keyDown(host, { key: "Escape" });
    expect(document.activeElement).toBe(item);
    expect(view.queryByRole("menu", { name: label })).toBeNull();
    fireEvent.pointerEnter(item);
    cross(neighbor);
    advance();
    expect(neighbor.getAttribute("aria-expanded")).toBe("true");

    // A vertical change followed immediately by horizontal travel must
    // reach the newly selected host list, even before the grace period.
    fireEvent.pointerMove(neighbor, { clientX: x + 110, clientY: 100 });
    fireEvent.pointerLeave(neighbor);
    fireEvent.pointerEnter(item, { clientX: x + 110, clientY: 130 });
    const switched = view.getByRole("menu", { name: label });
    fireEvent.pointerLeave(item);
    fireEvent.pointerEnter(switched, { clientX: left + 120, clientY: 130 });
    advance();
    expect(item.getAttribute("aria-expanded")).toBe("true");

    const ordinary = view.getByRole("menuitem", { name: "Pin to top" });
    cross(ordinary);
    fireEvent.pointerLeave(ordinary);
    fireEvent.pointerEnter(body);
    advance();
    expect(view.queryByRole("menu", { name: label })).toBeNull();
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

test("moving vertically between hosts with identical agents launches on the new host", async () => {
  const { Board } = await import("../../../../src/renderer/board/board-view");
  const { setup } = await import("./sidebar-view-fixtures");
  localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  const view = setup();
  const agents = [{ id: "claude", name: "Claude Code" }];
  view.source.getMachines = () => [
    { host: null, name: "localhost", available: true, agents },
    { host: "worker", name: "worker", available: true, agents },
  ];
  view.rerender(<Board source={view.source} />);
  await act(async () => {
    await Promise.resolve();
  });
  fireEvent.click(view.getByRole("button", { name: "Actions for Foom" }));
  fireEvent.pointerEnter(view.getByRole("menuitem", { name: "New agent" }));
  const local = view.getByRole("menuitem", { name: "localhost" });
  const worker = view.getByRole("menuitem", { name: "worker" });
  fireEvent.pointerEnter(local);
  expect(view.getByRole("menu", { name: "localhost" })).toBeTruthy();
  fireEvent.pointerMove(local, { clientX: 650, clientY: 130 });
  fireEvent.pointerLeave(local);
  fireEvent.pointerEnter(worker, { clientX: 650, clientY: 165 });
  fireEvent.pointerLeave(worker);
  const agent = view.getByRole("menuitem", { name: "Claude Code" });
  fireEvent.pointerEnter(agent, { clientX: 810, clientY: 165 });
  fireEvent.click(agent);
  await waitFor(() => {
    expect(view.command).toHaveBeenCalledWith({
      kind: "repository-launch",
      repository: "/foom",
      host: "worker",
      run: "claude",
    });
  });
});
