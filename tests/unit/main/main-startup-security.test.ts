import { mock, start } from "./main-fixture";
import type { ThemeBitmapWarningSource } from "../../../src/shared/theme-bitmap";
import { ThemeBitmaps } from "../../../src/main/themes/library";
import { join } from "node:path";

import { expect, test, vi } from "vitest";

test("loads worktree state from userData before creating a window", async () => {
  let finish: (() => void) | undefined;
  mock.openWorktrees.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => {
          resolve({ listRepositories: () => [] });
        };
      }),
  );
  await start(false);
  expect(mock.openWorktrees).toHaveBeenCalledWith(
    "/test/user-data",
    join("/test/user-data", ".foom", "worktrees"),
    [join("/test/user-data", ".foom", "config")],
    expect.any(Function),
  );
  expect(mock.construct).not.toHaveBeenCalled();
  finish?.();
  await vi.waitFor(() => {
    expect(mock.construct).toHaveBeenCalledOnce();
  });
});

test("reports persistence startup failures", async () => {
  const error = new Error("Cannot write state");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  mock.openWorktrees.mockRejectedValueOnce(error);
  await start();
  await vi.waitFor(() => {
    expect(mock.quit).toHaveBeenCalledOnce();
  });
  expect(mock.construct).not.toHaveBeenCalled();
  expect(log).toHaveBeenCalledWith("Unable to start the application:", error);
});

test("creates a sandboxed window, loads our document, and only shows it when ready", async () => {
  let loaded: (() => void) | undefined;
  mock.window.loadURL.mockReturnValueOnce(
    new Promise((resolve) => {
      loaded = resolve;
    }),
  );
  await start();
  const options = mock.construct.mock.calls[0]?.[0];
  expect(options?.show).toBe(false);
  expect(options?.acceptFirstMouse).toBe(true);
  expect(options?.webPreferences).toMatchObject({
    backgroundThrottling: false,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    webviewTag: false,
  });
  expect(mock.window.loadURL).toHaveBeenCalledWith("app://bundle/index.html");
  expect(mock.window.show).not.toHaveBeenCalled();
  expect(mock.window.webContents.setWindowOpenHandler.mock.calls[0]?.[0]()).toEqual({
    action: "deny",
  });
  mock.readyEvents.get("ready-to-show")?.();
  expect(mock.window.show).toHaveBeenCalledOnce();
  loaded?.();
  await Promise.resolve();
  expect(mock.window.show).toHaveBeenCalledOnce();
  for (const name of ["will-navigate", "will-attach-webview"]) {
    const event = { preventDefault: vi.fn() };
    mock.windowEvents.get(name)?.(event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  }
});

test("serves allowlisted local assets and rejects other hosts, paths, and methods", async () => {
  await start();
  const handler = mock.protocolHandle.mock.calls[0]?.[1];
  if (!handler) throw new Error("Missing protocol handler");
  for (const asset of [
    "index.html",
    "styles.css",
    "renderer.js",
    "renderer.css",
    "tokens.css",
    "fonts/archivo-black.ttf",
    "fonts/courier-prime.ttf",
    "fonts/crimson-pro.woff2",
    "fonts/oswald.woff2",
    "fonts/chivo-mono.woff2",
    "fonts/geist.ttf",
    "fonts/geist-mono.ttf",
    "fonts/HackNerdFontMono-Regular.woff2",
    "fonts/HackNerdFontMono-Bold.woff2",
  ]) {
    expect((await handler(new Request(`app://bundle/${asset}`))).status).toBe(200);
    expect(mock.fetch).toHaveBeenLastCalledWith(
      expect.stringMatching(new RegExp(`/renderer/${asset.replace(".", "\\.")}$$`)),
    );
  }
  for (const url of [
    "app://other/index.html",
    "app://bundle/main.js",
    "app://bundle/fonts/unknown.ttf",
    "app://bundle/fonts/geist-OFL.txt",
    "app://bundle/../preload.js",
  ]) {
    expect((await handler(new Request(url))).status).toBe(404);
  }
  expect((await handler(new Request("app://bundle/index.html", { method: "POST" }))).status).toBe(
    404,
  );
  expect(mock.fetch).toHaveBeenCalledTimes(14);
});

test("denies requested and checked permissions", async () => {
  await start();
  const callback = vi.fn();
  mock.permissionRequest.mock.calls[0]?.[0](null, "media", callback);
  expect(callback).toHaveBeenCalledWith(false);
  expect(mock.permissionCheck.mock.calls[0]?.[0]()).toBe(false);
});

test("registers activation to reopen a window", async () => {
  await start();
  expect(mock.appEvents.has("activate")).toBe(true);
});

test.each(["darwin", "linux", "win32"] as const)(
  "last-window policy follows %s",
  async (platform) => {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    await start();
    mock.appEvents.get("window-all-closed")?.({ preventDefault: vi.fn() });
    expect(mock.quit).toHaveBeenCalledTimes(platform === "darwin" ? 0 : 1);
  },
);

test("quits with a diagnostic if the document cannot load", async () => {
  const error = new Error("Load failed");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  mock.window.loadURL.mockRejectedValue(error);
  await start();
  await vi.waitFor(() => {
    expect(log).toHaveBeenCalledWith("Unable to load the application:", error);
    expect(mock.quit).toHaveBeenCalledOnce();
  });
});

test("quits with a diagnostic if startup fails", async () => {
  const error = new Error("Startup failed");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  mock.ready.mockRejectedValue(error);
  await start();
  expect(log).toHaveBeenCalledWith("Unable to start the application:", error);
  expect(mock.quit).toHaveBeenCalledOnce();
});

test("reveals a loaded board even without a hidden-window paint and does not show it twice", async () => {
  await start();
  await vi.waitFor(() => {
    expect(mock.window.show).toHaveBeenCalledOnce();
  });
  mock.readyEvents.get("ready-to-show")?.();
  expect(mock.window.show).toHaveBeenCalledOnce();
});

test("selects dev userData before locking and before readiness", async () => {
  await start();
  expect(mock.setPath).toHaveBeenCalledWith("userData", join("/test/user-data", "Foom Dev"));
  expect(mock.setPath.mock.invocationCallOrder[0]).toBeLessThan(
    mock.lock.mock.invocationCallOrder[0] ?? 0,
  );
  expect(mock.lock.mock.invocationCallOrder[0]).toBeLessThan(
    mock.ready.mock.invocationCallOrder[0] ?? 0,
  );
  expect(mock.construct.mock.calls[0]?.[0]).toMatchObject({
    title: "Foom Dev",
    webPreferences: {
      additionalArguments: ["--foom-development", expect.stringMatching(/^--foom-window-id=/)],
    },
  });
  const event = { preventDefault: vi.fn() };
  mock.windowEvents.get("page-title-updated")?.(event);
  expect(event.preventDefault).toHaveBeenCalledOnce();
});

test("duplicate launches exit without opening profile stores or shutdown writers", async () => {
  mock.lock.mockReturnValue(false);
  await start();
  expect(mock.quit).toHaveBeenCalledOnce();
  expect(mock.ready).not.toHaveBeenCalled();
  expect(mock.openWorktrees).not.toHaveBeenCalled();
  expect(mock.openSettings).not.toHaveBeenCalled();
  expect(mock.saveWindowSize).not.toHaveBeenCalled();
  expect(mock.appEvents.size).toBe(0);
});

test.each([false, true])(
  "second launch reveals and focuses existing window (minimized: %s)",
  async (minimized) => {
    await start();
    mock.window.show.mockClear();
    mock.window.isMinimized.mockReturnValue(minimized);
    mock.appEvents.get("second-instance")?.({ preventDefault: vi.fn() });
    expect(mock.window.restore).toHaveBeenCalledTimes(minimized ? 1 : 0);
    expect(mock.window.show).toHaveBeenCalledOnce();
    expect(mock.window.focus).toHaveBeenCalledOnce();
    mock.state.windows = [];
    mock.appEvents.get("second-instance")?.({ preventDefault: vi.fn() });
    expect(mock.window.focus).toHaveBeenCalledOnce();
  },
);

test("packaged builds keep their default profile and identity", async () => {
  mock.packaged = true;
  await start();
  expect(mock.setPath).not.toHaveBeenCalled();
  expect(mock.construct.mock.calls[0]?.[0]?.title).toBe("Foom");
  expect(mock.construct.mock.calls[0]?.[0]?.webPreferences?.devTools).toBe(false);
  expect(mock.construct.mock.calls[0]?.[0]?.webPreferences?.additionalArguments).toEqual([
    expect.stringMatching(/^--foom-window-id=/),
  ]);
});

test("a discovery initialization failure leaves the main window usable", async () => {
  mock.workspace.initializeControl.mockRejectedValueOnce(new Error("private profile"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await start();
  await vi.waitFor(() => {
    expect(warn).toHaveBeenCalledWith("Foom CLI discovery is unavailable.");
  });
  expect(mock.attachWorkspace).toHaveBeenCalled();
});

test("the board scheme serves only IDs that the active theme currently owns", async () => {
  await start();
  const handler = mock.protocolHandle.mock.calls.find(([scheme]) => scheme === "foom-theme")?.[1];
  if (!handler) throw new Error("Missing theme bitmap handler");
  const id = "a".repeat(64);
  const url = new Request(`foom-theme://bitmap/${id}`);
  mock.config.activeThemeImage.mockImplementationOnce(() => Uint8Array.of(1, 2));
  const response = await handler(url);
  expect(mock.config.activeThemeImage).toHaveBeenCalledWith(id);
  expect(response.headers.get("content-type")).toBe("image/png");
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(Uint8Array.of(1, 2));
  expect((await handler(url)).status).toBe(404);
  expect(mock.fetch).not.toHaveBeenCalled();
});

test("defers bitmap decoding until the first window loads", async () => {
  const loading = Promise.withResolvers<undefined>();
  mock.window.loadURL.mockReturnValueOnce(loading.promise);
  await start();
  try {
    expect(mock.config.deps?.deferThemeDecoding).toBe(true);
    expect(mock.config.startThemeDecoding).not.toHaveBeenCalled();
  } finally {
    loading.resolve(undefined);
  }
  await vi.waitFor(() => {
    expect(mock.config.startThemeDecoding).toHaveBeenCalledOnce();
  });
});

test("artwork warning changes refresh the theme catalog and recheck known source bytes", async () => {
  const sources: ThemeBitmapWarningSource[] = [
    {
      file: "art.png",
      digest: "fixture-source",
      warning: {
        file: "",
        path: "$.images.empty",
        reason: "image-status-color",
        severity: "warning",
      },
    },
  ];
  const warnings = sources.map(({ warning }) => warning);
  const verify = vi.spyOn(ThemeBitmaps.prototype, "verifyWarnings").mockResolvedValue(warnings);
  await start();

  expect(mock.reloadThemes).not.toHaveBeenCalled();
  mock.config.deps?.onArtworkWarningsChanged?.();
  expect(mock.reloadThemes).toHaveBeenCalledOnce();
  expect(await mock.config.deps?.verifyArtworkWarnings?.("art", sources)).toEqual(warnings);
  expect(verify).toHaveBeenCalledWith("art", sources);
});

test("a failed deferred bitmap refresh leaves the first window open", async () => {
  mock.config.startThemeDecoding.mockRejectedValueOnce(new Error("Config refresh failed"));
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  await start();
  await vi.waitFor(() => {
    expect(log).toHaveBeenCalledWith("Unable to refresh theme bitmaps");
  });
  expect(mock.window.loadURL).toHaveBeenCalledOnce();
  expect(mock.quit).not.toHaveBeenCalled();
});

test("main propagates bundled artwork refusals and keeps cancelled loads quiet", async () => {
  const refusal = new Error("Bundled PNG failed validation");
  const snapshot = { slots: {}, diagnostics: [], warningSources: [] };
  const load = vi
    .spyOn(ThemeBitmaps.prototype, "loadBuiltin")
    .mockResolvedValueOnce(snapshot)
    .mockRejectedValueOnce(refusal)
    .mockRejectedValueOnce(refusal);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  await start();
  const request = mock.config.deps?.loadBuiltinThemeBitmaps;
  const manifest = mock.config.deps?.builtinThemes?.get("machinist");
  if (!request || !manifest) throw new Error("Missing bundled theme loader");
  const controller = new AbortController();
  await expect(request("machinist", manifest, undefined, controller.signal)).resolves.toBe(
    snapshot,
  );
  expect(load).toHaveBeenCalledWith("machinist", manifest, undefined, controller.signal);

  const refusals = () =>
    log.mock.calls.filter(([message]) => message === "Bundled theme artwork refused");
  await expect(request("machinist", manifest, snapshot, controller.signal)).rejects.toBe(refusal);
  expect(refusals()).toEqual([["Bundled theme artwork refused", "machinist", refusal]]);
  controller.abort();
  await expect(request("machinist", manifest, snapshot, controller.signal)).rejects.toBe(refusal);
  expect(refusals()).toHaveLength(1);
});
