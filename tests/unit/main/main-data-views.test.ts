import { mock, start, invokeWindow } from "./main-fixture";
import { setupState } from "../../fixtures/setup";
import { expect, test, vi } from "vitest";
import type { DataView } from "../../../src/shared/data-views";
vi.mock("../../../src/main/fonts/terminal-fonts", () => ({
  listTerminalFonts: () => Promise.resolve(["Fixture Mono"]),
}));
vi.mock("../../../src/main/sounds/library", () => ({
  SoundLibrary: class {
    list = () => Promise.resolve([]);
  },
}));

test("each window subscribes to its own views and cannot request the other window's views", async () => {
  mock.openWorktrees.mockResolvedValue({
    worktreeRoot: "/trees",
    listRepositories: () => [{ path: "/repo", name: "repo" }],
  });
  mock.setupState.mockResolvedValue(setupState());
  await start();
  await invokeWindow(0, "settings:open");
  const boardViews: DataView[] = [
    "settings",
    "agents",
    "repositories",
    "worktrees",
    "sessions",
    "config",
    "sounds",
    "readiness",
  ];
  const settingsViews: DataView[] = [
    "settings",
    "hosts",
    "agents",
    "repositories",
    "environment",
    "config",
    "fonts",
    "sounds",
    "readiness",
  ];
  for (const [index, views] of [boardViews, settingsViews].entries()) {
    const window = mock.instances[index];
    if (!window) throw new Error("Expected a window for each role");
    for (const view of views) {
      await invokeWindow(index, "data:subscribe", {
        id: view,
        view,
        params: view === "worktrees" ? { repository: "/repo" } : {},
      });
      await vi.waitFor(() => {
        expect(window.webContents.send).toHaveBeenCalledWith(
          "data:snapshot",
          expect.objectContaining({ view }),
        );
      });
      expect(window.webContents.send).not.toHaveBeenCalledWith(
        "data:snapshot",
        expect.objectContaining({ view, error: "unavailable" }),
      );
      await invokeWindow(index, "data:unsubscribe", view);
    }
  }
  await expect(
    invokeWindow(0, "data:subscribe", {
      id: "environment",
      view: "environment",
      params: {},
    }),
  ).rejects.toThrow("foom-error:operation-failed");
  await expect(
    invokeWindow(1, "data:subscribe", {
      id: "sessions",
      view: "sessions",
      params: {},
    }),
  ).rejects.toThrow("foom-error:operation-failed");
});
