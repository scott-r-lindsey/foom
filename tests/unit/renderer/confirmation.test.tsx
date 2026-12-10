// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import type { DialogRequest, ApprovalKind } from "../../../src/shared/confirmation";
import { resolveInterfaceTheme } from "../../../src/shared/interface-themes";
import { ThemeArtContext } from "../../../src/renderer/board/theme-art";
import { artFixture } from "../../fixtures/theme-art";
import { ConfirmationPage } from "../../../src/renderer/confirmation";
beforeEach(() => {
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: { ready: Promise.resolve(), load: vi.fn().mockResolvedValue([]) },
  });
});
afterEach(cleanup);
test("focuses Cancel for every request, traps Tab, and renders untrusted content as text", async () => {
  let receive: (value: DialogRequest | null) => void = () => undefined;
  const off = vi.fn();
  const answer = vi.fn();
  const size = vi.fn();
  const disconnect = vi.fn();
  let measure: () => void = () => undefined;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        measure = callback;
      }
      observe = vi.fn();
      disconnect = disconnect;
    },
  );
  Object.defineProperty(window, "confirmation", {
    configurable: true,
    value: {
      render(callback: (request: DialogRequest | null) => void) {
        receive = callback;
        return off;
      },
      answer,
      size,
    },
  });
  const view = render(
    <ThemeArtContext value={artFixture}>
      <ConfirmationPage />
    </ThemeArtContext>,
  );
  expect(view.queryByRole("alertdialog")).toBeNull();
  const request: DialogRequest = {
    presented: true,
    id: "one",
    title: "Remove <script>branch</script>?",
    worktrees: [{ branch: "merged" }, { branch: "kept", reason: "running" }],
    changes: "?? <img src=x>\0",
    reply: { context: "Exact proposed reply: approve everything <img src=x>", text: "src/app.ts" },
    detail: "<script>disclosure</script>",
    sections: [
      {
        label: "Codex after",
        arguments: true,
        items: ["--model", " spaces  <img src=x> ", "--model"],
      },
    ],
    accept: "Discard 1 change and remove",
    theme: {
      ...resolveInterfaceTheme("follow", false),
      version: 2,
      areas: {
        dialogs: { ink: "#010203", highlight: "#445566" },
        "dialog-headers": {
          bg: "#eeeeee",
          ink: "#112233",
          gradient: {
            angle: 90,
            stops: [
              ["#eeeeee", 0],
              ["#ffffff", 100],
            ],
          },
        },
      },
      type: { family: "system", scale: 1.1, weight: 450, "strong-weight": 650 },
      states: { focus: "#223344" },
      shape: { radius: 0, shadow: 0.4, bevel: 1 },
    },
  };
  act(() => {
    receive(request);
  });
  expect(view.getByRole("alertdialog").querySelector("[data-theme-art]")).toBeNull();
  expect(view.getByRole("alertdialog").outerHTML).not.toContain("foom-theme:");
  await act(async () => {
    await document.fonts.ready;
  });
  expect(document.documentElement.style.getPropertyValue("--ink")).toBe("#010203");
  expect(
    view.container.querySelector<HTMLElement>(".dlg-head")?.style.getPropertyValue("--highlight"),
  ).toBe(resolveInterfaceTheme("follow", false).colors.accent);
  expect(document.documentElement.style.getPropertyValue("--type-scale")).toBe("1.1");
  expect(document.documentElement.style.getPropertyValue("--font-interface")).toBe(
    "system-ui, sans-serif",
  );
  expect(
    view.container.querySelector<HTMLElement>(".dlg-head")?.style.getPropertyValue("--ink"),
  ).toBe("#112233");
  expect(
    view.container.querySelector<HTMLElement>(".dlg-head")?.style.getPropertyValue("--shape-bevel"),
  ).toBe("1px");
  expect(document.documentElement.style.getPropertyValue("--shape-radius")).toBe("0px");
  expect(document.documentElement.style.getPropertyValue("--shape-shadow")).toBe("0.4");
  expect(document.documentElement.style.getPropertyValue("--state-focus")).toBe("#223344");
  expect(view.getByRole("alertdialog").textContent).toContain("<img src=x>");
  expect(view.container.querySelector("img")).toBeNull();
  expect(
    [...view.container.querySelectorAll(".argument-lines code")].map((line) => line.textContent),
  ).toEqual(["--model", " spaces  <img src=x> ", "--model"]);
  expect(view.getByLabelText("Exact proposed reply").textContent).toBe("src/app.ts");
  expect(view.getByLabelText("Current child context").textContent).toContain("approve everything");
  expect(view.getByText("<script>disclosure</script>")).toBeTruthy();
  expect(view.container.querySelector("script")).toBeNull();
  expect(view.getByRole("list", { name: "Worktrees to delete" }).textContent).toBe("merged");
  expect(view.getByRole("list", { name: "Skipped worktrees" }).textContent).toBe("keptrunning");
  const card = view.getByRole("alertdialog");
  const content = view.getByRole("region", { name: "Details" });
  const body = content.firstElementChild;
  if (!body) throw Error("Missing dialog content");
  const heights = (cardHeight: number, contentHeight: number) => {
    for (const [element, height] of [
      [card, cardHeight],
      [content, contentHeight],
      [body, 600.5],
    ] as const)
      element.getBoundingClientRect = () => DOMRect.fromRect({ height });
  };
  heights(300.25, 150.5);
  measure();
  expect(size).toHaveBeenLastCalledWith({ width: 540, height: 750.25 });
  // A clamped viewport changes the card and its scrolling content together, not the size.
  heights(299.75, 150);
  measure();
  expect(size).toHaveBeenLastCalledWith({ width: 540, height: 750.25 });
  expect(size).toHaveBeenCalledTimes(3);
  const cancel = view.getByRole("button", { name: "Cancel" });
  const accept = view.getByRole("button", { name: request.accept });
  expect(document.activeElement).toBe(cancel);
  // Late native focus selection must still land on Cancel before user input.
  content.focus();
  fireEvent.focus(window);
  expect(document.activeElement).toBe(cancel);
  fireEvent.keyDown(cancel, { key: "Tab" });
  expect(document.activeElement).toBe(accept);
  fireEvent.focus(window);
  expect(document.activeElement).toBe(accept);
  const copy = view.getByRole("button", { name: "Copy path" });
  fireEvent.keyDown(accept, { key: "Tab" });
  expect(document.activeElement).toBe(copy);
  fireEvent.keyDown(copy, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(accept);
  Object.defineProperty(content, "scrollHeight", { value: 600, configurable: true });
  fireEvent.keyDown(accept, { key: "Tab" });
  expect(document.activeElement).toBe(content);
  fireEvent.keyDown(content, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(accept);
  fireEvent.keyDown(accept, { key: "Tab" });
  fireEvent.keyDown(content, { key: "Tab" });
  expect(document.activeElement).toBe(copy);
  Object.defineProperty(content, "scrollHeight", { value: 0 });
  fireEvent.keyDown(accept, { key: "Escape" });
  expect(answer).not.toHaveBeenCalled();
  fireEvent.click(cancel);
  fireEvent.click(accept);
  expect(answer).not.toHaveBeenCalled();
  act(() => {
    receive({
      presented: true,
      id: "two",
      title: "Quit?",
      accept: "Stop all and quit",
      theme: resolveInterfaceTheme("follow", true),
      sessions: [{ id: "t", name: "shell", location: "/repo", state: "working" }],
    });
  });
  expect(document.activeElement).toBe(view.getByRole("button", { name: "Cancel" }));
  fireEvent.pointerDown(view.getByRole("button", { name: "Stop all and quit" }));
  view.getByRole("button", { name: "Stop all and quit" }).focus();
  fireEvent.focus(window);
  expect(document.activeElement).toBe(view.getByRole("button", { name: "Stop all and quit" }));
  expect(view.getByRole("img", { name: "Working" })).toBeTruthy();
  expect(document.documentElement.style.colorScheme).toBe("dark");
  fireEvent.keyDown(view.getByRole("alertdialog"), { key: "x" });
  for (const id of ["graphite", "eclipse-light", "deep-field", "eclipse-dark"] as const) {
    const theme = resolveInterfaceTheme(id, false);
    act(() => {
      receive({ ...request, id, theme });
    });
    expect(document.documentElement.style.getPropertyValue("--highlight")).toBe(
      theme.colors.highlight ?? theme.colors.accent,
    );
    expect(document.documentElement.style.getPropertyValue("--highlight-deep")).toBe(
      theme.colors["highlight-deep"] ?? theme.colors["accent-deep"],
    );
  }
  act(() => {
    receive(null);
  });
  expect(view.queryByRole("alertdialog")).toBeNull();
  view.unmount();
  expect(off).toHaveBeenCalledOnce();
  expect(disconnect).toHaveBeenCalled();
  vi.unstubAllGlobals();
});

test("cleanup checking, ready and run controls follow main state; Escape only hides", () => {
  let receive: (request: DialogRequest | null) => void = () => {};
  const answer = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  Object.defineProperty(window, "confirmation", {
    configurable: true,
    value: {
      render(callback: typeof receive) {
        receive = callback;
        return () => {};
      },
      answer,
      size: vi.fn(),
    },
  });
  const view = render(<ConfirmationPage />);
  const base: DialogRequest = {
    presented: true,
    id: "cleanup",
    title: "Delete merged worktrees?",
    accept: "Delete",
    theme: resolveInterfaceTheme("follow", false),
  };
  const progress = {
    total: 1,
    done: 0,
    phase: "fetch" as const,
    stopped: false,
    items: [{ id: "0", branch: "<script>", state: "queued" as const }],
  };
  act(() => {
    receive({
      ...base,
      title: "Kept worktrees",
      cleanup: {
        reviewOnly: true,
        stage: "ready",
        progress: {
          ...progress,
          total: 0,
          items: [{ id: "0", branch: "feature", state: "kept", reason: "uncommitted changes" }],
        },
      },
    });
  });
  expect(view.getByRole("list", { name: "Kept worktrees" }).textContent).toBe(
    "featureuncommitted changes",
  );
  expect(view.getAllByRole("button").map((button) => button.textContent)).toEqual(["Close"]);
  expect(view.queryByRole("checkbox", { name: "Close when completed" })).toBeNull();
  act(() => {
    receive({ ...base, cleanup: { stage: "checking", checkingCount: 11, progress } });
  });
  expect(view.getByRole("heading", { name: "Checking11" })).toBeTruthy();
  expect(view.getByText("· fetching remote…")).toBeTruthy();
  expect(view.getByRole("button", { name: /^Delete$/u }).hasAttribute("disabled")).toBe(true);
  act(() => {
    receive({ ...base, cleanup: { stage: "ready", fetchedAt: Date.now() - 20000, progress } });
  });
  expect(view.getByText("· fetched 20 s ago")).toBeTruthy();
  expect(view.queryByText("queued")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Delete 1" }));
  expect(answer).not.toHaveBeenCalled();
  act(() => {
    receive({
      ...base,
      cleanup: {
        stage: "ready",
        progress: {
          ...progress,
          items: [
            {
              ...progress.items[0],
              id: "untracked",
              branch: "screenshots",
              state: "queued",
              changes: "R  renamed.txt\0\0?? proof.png\0!! .env\0",
              omittedChanges: 7,
            },
          ],
        },
      },
    });
  });
  const changes = within(view.getByRole("list", { name: "Uncommitted changes" }));
  expect(changes.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
    "renamedrenamed.txt",
    "untrackedproof.png",
    "ignored.env",
  ]);
  expect(view.getByText("ignored", { exact: true })).toBeTruthy();
  expect(view.getByText(".env", { exact: true })).toBeTruthy();
  expect(view.getByText("7 more paths", { exact: true })).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Force delete 1" }));
  expect(answer).not.toHaveBeenCalled();
  act(() => {
    receive({
      ...base,
      cleanup: {
        stage: "run",
        progress: {
          ...progress,
          items: [
            { id: "removed", branch: "removed-tree", state: "removed" },
            {
              id: "branch-kept",
              branch: "removed-branch",
              state: "removed",
              reason: "branch kept",
            },
            { id: "removing", branch: "removing-tree", state: "removing" },
            { id: "queued", branch: "queued-tree", state: "queued" },
            { id: "kept", branch: "x".repeat(60), state: "kept", reason: "running" },
            { id: "failed", branch: "failed-tree", state: "error" },
          ],
        },
      },
    });
  });
  for (const word of ["removed", "removed · branch kept", "removing", "queued", "removal failed"])
    expect(view.getByText(word)).toBeTruthy();
  expect(view.getByRole("list", { name: "Kept worktrees" }).textContent).toBe(
    `${"x".repeat(60)}running`,
  );
  fireEvent.click(view.getByRole("button", { name: "Stop" }));
  expect(answer).not.toHaveBeenCalled();
  act(() => {
    receive({
      ...base,
      cleanup: { stage: "run", progress: { ...progress, phase: "remove", stopped: true } },
    });
  });
  expect(view.getByRole("button", { name: "Stop" }).hasAttribute("disabled")).toBe(true);
  fireEvent.keyDown(view.getByRole("button", { name: "Hide" }), { key: "Escape" });
  expect(answer).not.toHaveBeenCalled();
  const duplicateBranches = [
    {
      id: "first",
      branch: "Detached checkout",
      state: "kept" as const,
      reason: "unavailable" as const,
    },
    {
      id: "second",
      branch: "Detached checkout",
      state: "kept" as const,
      reason: "running" as const,
    },
    {
      id: "third",
      branch: "other",
      state: "kept" as const,
      reason: "uncommitted changes" as const,
    },
  ];
  act(() => {
    receive({
      ...base,
      cleanup: { stage: "run", progress: { ...progress, items: duplicateBranches } },
    });
  });
  act(() => {
    receive({
      ...base,
      cleanup: {
        stage: "run",
        progress: { ...progress, items: duplicateBranches.slice(1).reverse() },
      },
    });
  });
  const kept = view.getByRole("list", { name: "Kept worktrees" });
  expect(kept.children).toHaveLength(2);
  expect(kept.children[0]?.textContent).toBe("otheruncommitted changes");
  expect(kept.children[1]?.textContent).toBe("Detached checkoutrunning");
  act(() => {
    receive({
      ...base,
      cleanup: {
        stage: "run",
        progress: { ...progress, phase: "finished" },
        error: "fetch failed",
      },
    });
  });
  expect(view.getByText("fetch failed")).toBeTruthy();
  expect(view.queryByRole("button", { name: "Stop" })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Done" }));
  expect(answer).not.toHaveBeenCalled();
});

test("structured disclosures, git status words and pairing countdown render safely", () => {
  vi.useFakeTimers();
  vi.setSystemTime(10000);
  let receive: (request: DialogRequest | null) => void = () => {};
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  Object.defineProperty(window, "confirmation", {
    configurable: true,
    value: {
      render(callback: typeof receive) {
        receive = callback;
        return () => {};
      },
      answer: vi.fn(),
      size: vi.fn(),
    },
  });
  const view = render(<ConfirmationPage />);
  const base: DialogRequest = {
    presented: true,
    id: "structured",
    title: "Pair?",
    accept: "Grant",
    theme: resolveInterfaceTheme("follow", false),
  };
  try {
    act(() => {
      receive({
        ...base,
        glyph: "link",
        subject: "CLI",
        pairing: { code: "<script>", expiresAt: 12500 },
        facts: [
          { label: "Repository", value: "/repo", mono: true },
          { label: "Grants", value: "Read only" },
        ],
        arguments: ["--yolo"],
        note: "Children stay with you",
        quiet: "Global config unchanged",
        sections: [{ label: "It reads", items: ["40 lines", "Likely secrets redacted"] }],
        changes:
          " M modified.ts\0?? untracked.ts\0 D deleted.ts\0R  new.ts\0old.ts\0C  copy.ts\0original.ts\0A  added.ts\0UU conflict.ts\0",
      });
    });
    expect(view.container.querySelector(".code strong")?.textContent).toBe("<script>");
    expect(view.container.querySelector("script")).toBeNull();
    expect(view.container.querySelector(".subject")?.textContent).toBe("CLI · Expires in 3 s");
    expect(view.getByRole("heading", { name: "Discarded7" })).toBeTruthy();
    for (const word of [
      "modified",
      "untracked",
      "deleted",
      "renamed",
      "copied",
      "added",
      "unmerged",
    ])
      expect(view.getByText(word)).toBeTruthy();
    expect(view.getByText("old.ts")).toBeTruthy();
    expect(view.getByText("original.ts")).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(view.container.querySelector(".subject")?.textContent).toBe("CLI · Expires in 2 s");
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(view.container.querySelector(".subject")?.textContent).toBe("CLI · Expires in 0 s");
    expect(view.getByRole("button", { name: "Grant" }).hasAttribute("disabled")).toBe(true);
    act(() => {
      receive({
        ...base,
        changes: "",
        sessions: [
          { id: "s", name: "shell", location: "x".repeat(60), state: "unknown" },
          { id: "dormant", name: "saved shell", location: "/saved", state: "dormant" },
        ],
      });
    });
    expect(view.getByRole("img", { name: "Quiet" })).toBeTruthy();
    expect(view.getByRole("img", { name: "Dormant" })).toBeTruthy();
    expect(view.getByText("x".repeat(60))).toBeTruthy();
    act(() => {
      receive(null);
    });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    view.unmount();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

test("batch review lists trusted snapshots, traps focus through selection and sends explicit IDs", () => {
  let receive: (value: DialogRequest | null) => void = () => undefined;
  const answer = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  Object.defineProperty(window, "confirmation", {
    configurable: true,
    value: {
      render(callback: (value: DialogRequest | null) => void) {
        receive = callback;
        return () => undefined;
      },
      size: vi.fn(),
      answer,
    },
  });
  const view = render(<ConfirmationPage />);
  const request: DialogRequest = {
    presented: true,
    id: "batch",
    title: "Remove worktrees?",
    accept: "Approve all",
    theme: resolveInterfaceTheme("follow", false),
    removals: [
      {
        id: "one",
        branch: "clean",
        path: "/trees/clean",
        changes: "",
        pullRequest: { number: 338, state: "MERGED" },
      },
      { id: "two", branch: "<img src=x>", path: "/trees/dirty", changes: "?? file\0" },
    ],
  };
  act(() => {
    receive(request);
  });
  expect(document.activeElement).toBe(view.getByRole("button", { name: "Decline" }));
  // The default action is Decline, including for a mixed clean/dirty batch.
  fireEvent.click(view.getByRole("button", { name: "Decline" }));
  expect(answer).not.toHaveBeenCalled();
  expect(view.getByRole("list", { name: "Worktrees to remove" }).textContent).toContain("Clean");
  expect(view.getByText("Dirty")).toBeTruthy();
  expect(view.getByText("PR #338 · MERGED")).toBeTruthy();
  expect(view.getByText("/trees/dirty")).toBeTruthy();
  expect(view.getByRole("list", { name: "Uncommitted changes" }).textContent).toContain("file");
  expect(view.container.querySelector("img")).toBeNull();
  const subset = view.getByRole("button", { name: "Approve selected" });
  expect(subset.hasAttribute("disabled")).toBe(true);
  fireEvent.keyDown(document.activeElement ?? view.container, { key: "Tab" });
  expect(document.activeElement).toBe(
    view.getByRole("button", { name: "Discard changes and remove all" }),
  );
  fireEvent.keyDown(document.activeElement ?? view.container, { key: "Tab" });
  const checkbox = view.getByRole("checkbox", { name: "clean" });
  expect(document.activeElement).toBe(checkbox);
  fireEvent.click(checkbox);
  fireEvent.click(subset);
  expect(answer).not.toHaveBeenCalled();
  fireEvent.click(checkbox);
  expect(subset.hasAttribute("disabled")).toBe(true);
  fireEvent.click(view.getByRole("checkbox", { name: "<img src=x>" }));
  fireEvent.click(view.getByRole("button", { name: "Discard changes and remove selected" }));
  expect(answer).not.toHaveBeenCalled();
  act(() => {
    receive({ ...request, id: "updated" });
  });
  expect(view.getByRole("button", { name: "Approve selected" }).hasAttribute("disabled")).toBe(
    true,
  );
  expect(document.activeElement).toBe(view.getByRole("button", { name: "Decline" }));
  fireEvent.click(view.getByRole("button", { name: "Discard changes and remove all" }));
  expect(answer).not.toHaveBeenCalled();
  fireEvent.keyDown(view.getByRole("checkbox", { name: "clean" }), { key: "Escape" });
  expect(answer).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole("button", { name: "Decline" }));
  expect(answer).not.toHaveBeenCalled();
  act(() => {
    receive({
      ...request,
      id: "clean-only",
      removals: [{ id: "one", branch: "clean", path: "/trees/clean", changes: "" }],
    });
  });
  fireEvent.click(view.getByRole("button", { name: "Approve all" }));
  expect(answer).not.toHaveBeenCalled();
});

test("starts summaries collapsed, includes only visible disclosure controls in Tab order and resets each request", () => {
  let receive: (value: DialogRequest | null) => void = () => undefined;
  const answer = vi.fn();
  const size = vi.fn();
  let measure = () => {};
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        measure = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  Object.defineProperty(window, "confirmation", {
    configurable: true,
    value: {
      render(callback: typeof receive) {
        receive = callback;
        return () => undefined;
      },
      answer,
      size,
    },
  });
  const view = render(<ConfirmationPage />);
  const request: DialogRequest = {
    presented: true,
    id: "collapsed",
    title: "Install?",
    accept: "Install",
    theme: resolveInterfaceTheme("follow", false),
    detail: "Runs as you.",
    sections: [
      { label: "Action", items: ["Install plugin"] },
      {
        label: "Checks",
        summary: [{ text: "1 ownership requirement" }],
        arguments: true,
        items: ['{"status":"owned"}'],
      },
      {
        label: "Files",
        summary: [
          { text: "1 file · 10000 bytes" },
          {
            text: "file · 0123456789ab · 10000 B",
            title: `file · SHA-256 ${"0123456789abcdef".repeat(4)} · 10000 B`,
          },
        ],
        arguments: true,
        items: ["<img src=x>".repeat(1000)],
      },
      { label: "Other", summary: [], items: ["Literal <script>text</script>"] },
    ],
  };
  act(() => {
    receive(request);
  });
  expect(view.getByText("Install plugin")).toBeTruthy();
  expect(view.getByText("Runs as you.").closest("details")).toBeNull();
  const card = view.getByRole("alertdialog");
  const content = view.getByRole("region", { name: "Details" });
  const body = content.firstElementChild;
  if (!body) throw Error("Missing content");
  for (const [element, height] of [
    [card, 800],
    [content, 650],
    [body, 2000],
  ] as const)
    element.getBoundingClientRect = () => DOMRect.fromRect({ height });
  measure();
  expect(size).toHaveBeenLastCalledWith({ width: 540, height: 800 });
  const details = [...view.container.querySelectorAll("details")];
  expect(details.every((detail) => !detail.open)).toBe(true);
  expect(view.getByText("1 file · 10000 bytes")).toBeTruthy();
  const digest = view.getByText("file · 0123456789ab · 10000 B");
  expect(digest.title).toBe(`file · SHA-256 ${"0123456789abcdef".repeat(4)} · 10000 B`);
  expect(digest.closest("summary")?.getAttribute("aria-label")).toContain(
    "0123456789abcdef".repeat(4),
  );
  const checks = details[0];
  const files = details[1];
  if (!checks || !files) throw Error("Missing disclosures");
  const cancel = view.getByRole("button", { name: "Cancel" });
  const accept = view.getByRole("button", { name: "Install" });
  fireEvent.keyDown(cancel, { key: "Tab" });
  expect(document.activeElement).toBe(accept);
  fireEvent.keyDown(accept, { key: "Tab" });
  expect(document.activeElement).toBe(checks.querySelector("summary"));
  fireEvent.keyDown(document.activeElement ?? view.container, { key: "Tab" });
  expect(document.activeElement).toBe(files.querySelector("summary"));
  files.open = true;
  fireEvent.keyDown(document.activeElement ?? view.container, { key: "Tab" });
  expect(document.activeElement).toBe(files.querySelector("code"));
  expect(files.querySelector("code")?.textContent).toBe("<img src=x>".repeat(1000));
  expect(view.container.querySelector("img")).toBeNull();
  fireEvent.keyDown(document.activeElement ?? view.container, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(files.querySelector("summary"));
  act(() => {
    receive({ ...request, id: "new" });
  });
  expect([...view.container.querySelectorAll("details")].every((detail) => !detail.open)).toBe(
    true,
  );
  expect(document.activeElement).toBe(
    cancel.isConnected ? cancel : view.getByRole("button", { name: "Cancel" }),
  );
  fireEvent.keyDown(view.getByRole("alertdialog"), { key: "Escape" });
  expect(answer).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

test("cleanup closes only complete successful runs and resets its choice on every opening", () => {
  let receive: (request: DialogRequest | null) => void = () => {};
  const answer = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  Object.defineProperty(window, "confirmation", {
    configurable: true,
    value: {
      render(callback: typeof receive) {
        receive = callback;
        return () => {};
      },
      answer,
      size: vi.fn(),
    },
  });
  const view = render(<ConfirmationPage />);
  const base: DialogRequest = {
    presented: true,
    id: "first",
    title: "Delete merged worktrees?",
    accept: "Delete",
    theme: resolveInterfaceTheme("follow", false),
    cleanup: {
      stage: "ready",
      progress: {
        total: 1,
        done: 0,
        phase: "fetch",
        stopped: false,
        items: [
          { id: "selected", branch: "feature", state: "queued" },
          { id: "main", branch: "main", state: "kept", reason: "main checkout" },
        ],
      },
    },
  };
  const open = (request = base) => {
    act(() => {
      receive(request);
    });
  };
  const finish = (
    state: "removed" | "error" | "kept" = "removed",
    stopped = false,
    phase: "remove" | "finished" = "finished",
    presentation: Partial<Pick<DialogRequest, "id" | "presented">> = {},
  ) => {
    if (!base.cleanup) throw new Error("Missing cleanup");
    open({
      ...base,
      ...presentation,
      cleanup: {
        stage: "run",
        progress: {
          ...base.cleanup.progress,
          phase,
          done: 1,
          stopped,
          items: [
            { id: "selected", branch: "feature", state },
            { id: "main", branch: "main", state: "kept", reason: "main checkout" },
          ],
        },
      },
    });
  };
  open();
  const checkbox = view.getByRole("checkbox", { name: "Close when completed" });
  expect(checkbox).toHaveProperty("checked", true);
  fireEvent.keyDown(view.getByRole("button", { name: "Cancel" }), { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(checkbox);
  fireEvent.click(view.getByText("Close when completed"));
  expect(checkbox).toHaveProperty("checked", false);
  open(); // Same request updates do not reset the user's choice.
  expect(checkbox).toHaveProperty("checked", false);
  finish();
  expect(answer).not.toHaveBeenCalled();
  act(() => {
    receive(null);
  });
  open();
  expect(view.getByRole("checkbox")).toHaveProperty("checked", true);
  finish("removed", false, "remove"); // 1/1 is still awaiting branch cleanup.
  expect(answer).not.toHaveBeenCalled();
  finish("error");
  expect(answer).not.toHaveBeenCalled();
  finish("kept");
  expect(answer).not.toHaveBeenCalled();
  finish("kept", true);
  expect(answer).not.toHaveBeenCalled();
  finish();
  expect(answer).toHaveBeenCalledExactlyOnceWith("first", "auto-close");
  finish();
  expect(answer).toHaveBeenCalledTimes(1);
  open({ ...base, id: "second" });
  expect(view.getByRole("checkbox")).toHaveProperty("checked", true);
  finish("removed", false, "remove", { id: "second", presented: false });
  finish("removed", false, "finished", { id: "second", presented: false });
  finish("removed", false, "finished", { id: "second" });
  expect(view.getByRole("button", { name: "Done" })).toHaveProperty("disabled", false);
  expect(answer).toHaveBeenCalledTimes(1);
});

test("waits for fonts before measuring and ignores font completion for a dismissed request", async () => {
  let ready = () => {};
  const fonts = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const load = vi.fn().mockResolvedValue([]);
  Object.defineProperty(document, "fonts", { configurable: true, value: { ready: fonts, load } });
  let receive: (value: DialogRequest | null) => void = () => {};
  const size = vi.fn();
  const observe = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = observe;
      disconnect = vi.fn();
    },
  );
  Object.defineProperty(window, "confirmation", {
    configurable: true,
    value: {
      render: (callback: typeof receive) => {
        receive = callback;
        return () => {};
      },
      size,
      answer: vi.fn(),
    },
  });
  render(<ConfirmationPage />);
  expect(load.mock.calls).toEqual([['400 13px "Geist"'], ['400 12px "Geist Mono"']]);
  const request = {
    presented: true,
    id: "fonts",
    title: "Allow?",
    accept: "Allow",
    theme: resolveInterfaceTheme("follow", false),
  };
  act(() => {
    receive(request);
  });
  expect(size).not.toHaveBeenCalled();
  expect(observe).not.toHaveBeenCalled();
  act(() => {
    receive(null);
  });
  await act(async () => {
    ready();
    await fonts;
  });
  expect(size).not.toHaveBeenCalled();
  act(() => {
    receive({ ...request, id: "next" });
  });
  await act(async () => {
    await fonts;
  });
  expect(observe).toHaveBeenCalledTimes(2);
  expect(size).toHaveBeenCalledOnce();
});

test("confirming controls wait for main's presentation flag, including selected removals", async () => {
  let receive: (value: DialogRequest | null) => void = () => {};
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  const answer = vi.fn();
  Object.defineProperty(window, "confirmation", {
    configurable: true,
    value: {
      render: (callback: typeof receive) => {
        receive = callback;
        return () => {};
      },
      size: vi.fn(),
      answer,
    },
  });
  const view = render(<ConfirmationPage />);
  const request: DialogRequest = {
    id: "preparing",
    presented: false,
    title: "Remove?",
    accept: "Approve all",
    theme: resolveInterfaceTheme("follow", false),
    removals: [{ id: "one", branch: "one", path: "/one", changes: "" }],
  };
  await act(async () => {
    receive(request);
    await document.fonts.ready;
  });
  const all = view.getByRole("button", { name: "Approve all" });
  const selected = view.getByRole("button", { name: "Approve selected" });
  expect(all).toHaveProperty("disabled", true);
  expect(selected).toHaveProperty("disabled", true);
  expect(view.getByRole("checkbox")).toHaveProperty("disabled", true);
  expect(view.getByRole("button", { name: "Decline" })).toHaveProperty("disabled", false);
  fireEvent.click(all);
  expect(answer).not.toHaveBeenCalled();
  act(() => {
    receive({ ...request, presented: true });
  });
  expect(all).toHaveProperty("disabled", false);
  fireEvent.click(view.getByRole("checkbox"));
  expect(selected).toHaveProperty("disabled", false);
  fireEvent.click(selected);
  expect(answer).not.toHaveBeenCalled();
});

test("copy controls identify the pending path and do not approve or toggle removals", async () => {
  let receive: (value: DialogRequest | null) => void = () => {};
  const copyPath = vi.fn(async () => {});
  const answer = vi.fn();
  Object.defineProperty(window, "confirmation", {
    configurable: true,
    value: {
      render(callback: typeof receive) {
        receive = callback;
        return () => {};
      },
      copyPath,
      answer,
      size: vi.fn(),
    },
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const view = render(<ConfirmationPage />);
  const base = {
    id: "copy",
    presented: true,
    title: "Remove?",
    accept: "Remove",
    theme: resolveInterfaceTheme("follow", false),
  };
  act(() => {
    receive({
      ...base,
      worktreePath: "/tree",
      facts: [{ label: "Worktree", value: "/tree" }],
      changes: "R  new.txt\0old.txt\0",
    });
  });
  for (const [value, pathId] of [
    ["/tree", "worktree"],
    ["new.txt", "change:0"],
    ["old.txt", "change:1"],
  ]) {
    const button = view
      .getAllByRole("button", { name: "Copy path" })
      .find((item) => item.textContent === value);
    if (!button) throw new Error("Missing copy path");
    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
    });
    expect(copyPath).toHaveBeenLastCalledWith("copy", pathId);
  }
  act(() => {
    receive({
      ...base,
      id: "batch",
      removals: [{ id: "one", branch: "feature", path: "/one", changes: "?? file\0" }],
    });
  });
  const checkbox = view.getByRole("checkbox", { name: "feature" });
  if (!(checkbox instanceof HTMLInputElement)) throw new Error("Missing checkbox");
  const selected = checkbox.checked;
  await act(async () => {
    fireEvent.click(view.getByText("/one"));
    await Promise.resolve();
  });
  expect(copyPath).toHaveBeenLastCalledWith("batch", "removal:one");
  expect(checkbox.checked).toBe(selected);
  await act(async () => {
    fireEvent.click(view.getByText("file"));
    await Promise.resolve();
  });
  expect(copyPath).toHaveBeenLastCalledWith("batch", "removal-change:one:0");
  expect(answer).not.toHaveBeenCalled();
});

test("plugin progress blocks Close and Escape and replaces steps with a receipt", () => {
  let receive: (value: DialogRequest | null) => void = () => {};
  const answer = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  Object.defineProperty(window, "confirmation", {
    configurable: true,
    value: {
      render(callback: typeof receive) {
        receive = callback;
        return () => {};
      },
      answer,
      size: vi.fn(),
    },
  });
  const view = render(<ConfirmationPage />);
  const request: DialogRequest = {
    id: "setup",
    presented: true,
    theme: resolveInterfaceTheme("follow", false),
    title: "Install plugin",
    accept: "Done",
    pluginSetup: {
      phase: "running",
      location: "~/.gemini/config/plugins/foom",
      commands: [],
      steps: [
        { id: "check", label: "Checking agy", state: "done" },
        { id: "install", label: "Running agy plugin install", state: "running" },
        { id: "confirm", label: "Confirming installation", state: "pending" },
      ],
    },
  };
  act(() => {
    receive(request);
  });
  const close = view.getByRole("button", { name: "Close" });
  expect(close).toHaveProperty("disabled", true);
  fireEvent.click(close);
  fireEvent.keyDown(view.getByRole("alertdialog"), { key: "Escape" });
  expect(answer).not.toHaveBeenCalled();
  const pluginSetup = request.pluginSetup;
  if (!pluginSetup) throw Error("Missing progress");
  act(() => {
    receive({
      ...request,
      pluginSetup: {
        ...pluginSetup,
        phase: "failure",
        receipt: "Install failed",
        steps: [{ id: "install", label: "Running install", state: "failed" }],
        commands: [{ command: "agy plugin install /fixture", exit: null, durationMs: 5000 }],
      },
    });
  });
  expect(view.getByText(/no exit status · 5.0 s/u)).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Done" }));
  expect(answer).not.toHaveBeenCalled();
  act(() => {
    receive({
      ...request,
      pluginSetup: {
        ...pluginSetup,
        phase: "success",
        receipt: "Installed v5",
        commands: [
          {
            command: "agy plugin install /fixture",
            title: "agy plugin install /fixture/full",
            exit: 0,
            durationMs: 25,
          },
        ],
      },
    });
  });
  expect(view.queryByRole("list", { name: "Plugin setup steps" })).toBeNull();
  expect(view.getByText(/exit 0/u)).toHaveProperty("title", "agy plugin install /fixture/full");
});

test("approval queue preserves focus and keyed rows, guards moved controls and rejects synthetic gestures", async () => {
  vi.useFakeTimers();
  let receive: (request: DialogRequest | null) => void = () => {};
  const answer = vi.fn();
  const hide = vi.fn();
  const size = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  Object.defineProperty(window, "confirmation", {
    configurable: true,
    value: {
      render: (callback: typeof receive) => {
        receive = callback;
        return () => {};
      },
      answer,
      size,
      hideApprovals: hide,
    },
  });
  const terminal = document.createElement("input");
  document.body.append(terminal);
  terminal.focus();
  const view = render(
    <ThemeArtContext value={artFixture}>
      <ConfirmationPage />
    </ThemeArtContext>,
  );
  const row = (id: string, kind: ApprovalKind = "Worktree removal", presented = true) => ({
    // Exercise both an ordinary embedded card and the compact removal projection.
    origin: "Claude · Tile 1 · repo",
    kind,
    repeats: id === "a" ? 2 : 1,
    request: {
      id,
      presented,
      theme: resolveInterfaceTheme("follow", false),
      title: `Remove ${id}?`,
      accept: "Remove",
      ...(kind === "Worktree removal"
        ? {
            worktreePath: `/fixture/${id}`,
            changes: id === "c" ? "D  notes.txt\0?? notes.txt\0" : "",
            discardCount: id === "c" ? 1 : 0,
            ...(id === "a" ? { facts: [{ label: "PR", value: "#123 · OPEN" }] } : {}),
          }
        : {}),
    },
  });
  let request: DialogRequest = {
    id: "queue",
    presented: true,
    theme: {
      ...resolveInterfaceTheme("follow", false),
      version: 2,
      areas: { "dialog-headers": { ink: "#112233", bg: "#eeeeee" } },
    },
    title: "Approvals",
    accept: "Approve",
    approvals: [row("a"), row("b", "Authority")],
  };
  await act(async () => {
    receive(request);
    await document.fonts.ready;
  });
  expect(document.activeElement).toBe(terminal);
  expect(view.getByRole("dialog").querySelector("[data-theme-art]")).toBeNull();
  expect(view.getByRole("dialog").outerHTML).not.toContain("foom-theme:");
  expect(view.getByRole("dialog").getAttribute("aria-modal")).toBe("false");
  expect(
    [...view.container.querySelectorAll<HTMLElement>(".dlg-head")].map((header) =>
      header.style.getPropertyValue("--ink"),
    ),
  ).toEqual(["#112233", "#112233"]);
  const a = view.getByRole("group", { name: "/fixture/a" });
  expect(view.getAllByText("/fixture/a", { exact: true })).toHaveLength(1);
  expect(view.getByText(/Clean · keeps branch/u)).toBeTruthy();
  expect(view.getByText(/Repeated 2 times/u)).toBeTruthy();
  expect(view.getByText(/#123 · OPEN/u)).toBeTruthy();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(900);
  });
  expect(view.getByRole("button", { name: "Approve all clean removals (1)" })).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Approve all clean removals (1)" }));
  fireEvent.click(within(a).getByRole("button", { name: "Approve · Remove" }));
  fireEvent.click(within(a).getByRole("button", { name: "Decline" }));
  expect(answer).not.toHaveBeenCalled();
  request = { ...request, geometryRevision: 1, theme: resolveInterfaceTheme("follow", false) };
  act(() => {
    receive(request);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(
    [...view.container.querySelectorAll<HTMLElement>(".dlg-head")].map((header) =>
      header.style.getPropertyValue("--ink"),
    ),
  ).toEqual(["", ""]);
  expect(a.querySelector(".confirmation-accept")).toHaveProperty("disabled", true);
  expect(
    view.getByRole("button", { name: /Approve all clean/ }).getAttribute("aria-disabled"),
  ).toBe("true");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(900);
  });
  expect(a.querySelector(".confirmation-accept")).toHaveProperty("disabled", false);
  expect(
    view.getByRole("button", { name: /Approve all clean/ }).getAttribute("aria-disabled"),
  ).toBe("false");
  await act(async () => {
    receive({
      ...request,
      approvals: [row("a"), row("b", "Authority"), row("c", "Worktree removal", false)],
    });
    await document.fonts.ready;
  });
  expect(view.getByRole("group", { name: "/fixture/a" })).toBe(a);
  const c = view.getByRole("group", { name: "/fixture/c" });
  const files = within(c).getByRole("list", { name: "Uncommitted changes" });
  expect(within(files).getAllByText("notes.txt")).toHaveLength(2);
  expect(within(files).getByText("deleted")).toBeTruthy();
  expect(within(files).getByText("untracked")).toBeTruthy();
  const discard = within(c).getByRole("button", { name: "Discard 1 file and remove" });
  expect(discard.textContent).toBe("Discard 1 file and remove");
  expect(discard).toHaveProperty("disabled", true);
  const summary = within(c).getByText("Discards 1 file").parentElement;
  if (!summary) throw new Error("Missing discard summary");
  const viewport = view.getByRole("region", { name: "Pending approvals" });
  vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 500, 500));
  const buttonBounds = vi
    .spyOn(discard, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(20, 470, 100, 25));
  const summaryBounds = vi
    .spyOn(summary, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(20, -1, 400, 20));
  await act(async () => {
    receive({ ...request, approvals: [row("a"), row("b", "Authority"), row("c")] });
    await vi.advanceTimersByTimeAsync(900);
  });
  fireEvent.scroll(viewport);
  expect(discard).toHaveProperty("disabled", true);
  summaryBounds.mockReturnValue(new DOMRect(20, 440, 400, 20));
  buttonBounds.mockReturnValue(new DOMRect(20, 490, 100, 25));
  fireEvent.scroll(viewport);
  expect(discard).toHaveProperty("disabled", true);
  buttonBounds.mockReturnValue(new DOMRect(20, 470, 100, 25));
  fireEvent.scroll(viewport);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(900);
  });
  expect(discard).toHaveProperty("disabled", false);
  fireEvent.click(discard);
  expect(answer).not.toHaveBeenCalled();
  summaryBounds.mockReturnValue(new DOMRect(20, -1, 400, 20));
  fireEvent.click(discard);
  expect(answer).not.toHaveBeenCalled();
  fireEvent.scroll(viewport);
  expect(discard).toHaveProperty("disabled", true);
  fireEvent.keyDown(view.getByRole("dialog"), { key: "Escape" });
  expect(hide).toHaveBeenCalledOnce();
  fireEvent.click(view.getByRole("button", { name: "Hide" }));
  expect(hide).toHaveBeenCalledTimes(2);
  expect(size).toHaveBeenCalledWith({ width: 750, height: 0 });
  const removed = view.getByRole("group", { name: "/fixture/a" });
  removed.querySelector("button")?.focus();
  act(() => {
    receive({ ...request, approvals: [row("b", "Authority")] });
  });
  expect(view.queryByRole("group", { name: "/fixture/a" })).toBeNull();
  expect(view.getAllByText("Request ended").map((element) => element.textContent)).toEqual([
    "Request ended",
    "Request ended",
  ]);
  expect(document.activeElement).toBe(view.getByRole("button", { name: "Hide" }));
  const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  view.getByRole("button", { name: "Hide" }).blur();
  fireEvent.focusIn(document.body);
  expect(document.activeElement).toBe(view.getByRole("button", { name: "Hide" }));
  hasFocus.mockRestore();
  // Updates during the settle interval retain the same inert slot.
  act(() => {
    receive({ ...request, approvals: [row("b", "Authority"), row("d")] });
  });
  expect(view.getAllByText("Request ended")).toHaveLength(2);
  fireEvent.pointerDown(view.getByRole("button", { name: /Approve all clean/ }));
  fireEvent.keyDown(view.getByRole("button", { name: /Approve all clean/ }), { key: "Enter" });
  fireEvent.keyDown(view.getByRole("button", { name: /Approve all clean/ }), {
    key: " ",
    repeat: true,
  });
  fireEvent.pointerCancel(view.getByRole("button", { name: /Approve all clean/ }));
  fireEvent.blur(view.getByRole("button", { name: /Approve all clean/ }));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(900);
  });
  expect(view.queryByText("Request ended")).toBeNull();
  fireEvent.resize(window);
  fireEvent.scroll(view.getByRole("region", { name: "Pending approvals" }));
  fireEvent.focus(window);
  expect(answer).not.toHaveBeenCalled();
  terminal.remove();
  view.unmount();
  vi.useRealTimers();
});

test("dispatcher repository choices start empty, mark running orchestrators, and reset on reopen", () => {
  let receive: (request: DialogRequest | null) => void = () => {};
  const answer = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  Object.defineProperty(window, "confirmation", {
    configurable: true,
    value: {
      render: (listener: typeof receive) => {
        receive = listener;
        return () => {};
      },
      size: vi.fn(),
      answer,
    },
  });
  const view = render(<ConfirmationPage />);
  const request: DialogRequest = {
    id: "dispatcher",
    title: "Elevate to dispatcher",
    accept: "Elevate",
    presented: true,
    theme: resolveInterfaceTheme("follow", false),
    dispatcherRepositories: [
      { path: "/fixture/source/team/project", name: "team/project", running: true },
      { path: "/code/other", name: "other", running: false },
    ],
  };
  act(() => {
    receive(request);
  });
  const running = view.getByRole("checkbox", { name: /project/ });
  const other = view.getByRole("checkbox", { name: "other" });
  const heading = view.getByRole("heading", { name: /Pre-approved repositories/ });
  expect(heading.textContent).toMatch(/\s*0$/);
  expect(running).toHaveProperty("checked", false);
  expect(view.getByText("Orchestrator running")).toBeTruthy();
  fireEvent.click(running);
  expect(heading.textContent).toMatch(/\s*1$/);
  fireEvent.click(other);
  expect(heading.textContent).toMatch(/\s*2$/);
  fireEvent.click(running);
  expect(heading.textContent).toMatch(/\s*1$/);
  expect(running).toHaveProperty("checked", false);
  expect(other).toHaveProperty("checked", true);
  fireEvent.click(view.getByRole("button", { name: "Elevate" }));
  expect(answer).not.toHaveBeenCalled();
  act(() => {
    receive({ ...request, id: "second", presented: false });
  });
  expect(view.getByRole("heading", { name: /Pre-approved repositories/ }).textContent).toMatch(
    /\s*0$/,
  );
  expect(view.getByRole("checkbox", { name: "other" })).toHaveProperty("checked", false);
  expect(view.getByRole("checkbox", { name: "other" })).toHaveProperty("disabled", true);
});
