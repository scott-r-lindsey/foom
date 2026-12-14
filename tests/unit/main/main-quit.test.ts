import { mock, start, quitting, previewMock } from "./main-fixture";
import { expect, test, vi } from "vitest";

test("window close requests the same quit path without destroying the window", async () => {
  await start();
  const event = { preventDefault: vi.fn() };
  mock.windowEvents.get("close")?.(event);
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(mock.quit).not.toHaveBeenCalled();
  await vi.waitFor(() => {
    expect(mock.quit).toHaveBeenCalledOnce();
  });
});

test.each([1, 3])(
  "cancel preserves %s running terminals and permits another attempt",
  async (count) => {
    mock.terminals.runningCount = count;
    await start();
    expect(quitting().preventDefault).toHaveBeenCalledOnce();
    expect(mock.message).toHaveBeenCalledWith(
      expect.objectContaining({
        title: `Quit with ${String(count)} ${count === 1 ? "terminal" : "terminals"} running?`,
        accept: "Stop all and quit",
      }),
    );
    await vi.waitFor(() => {
      expect(mock.message).toHaveResolved();
    });
    expect(mock.terminals.shutdown).not.toHaveBeenCalled();
    expect(mock.quit).not.toHaveBeenCalled();
    quitting();
    expect(mock.message).toHaveBeenCalledTimes(2);
  },
);

test("retrying quit dismisses the unavailable-confirmation error without waiting for it", async () => {
  mock.terminals.runningCount = 1;
  const prompt = Promise.withResolvers<{ response: number }>();
  mock.message.mockReturnValueOnce(prompt.promise).mockResolvedValueOnce({ response: 1 });
  const alert = Promise.withResolvers<{ response: number }>();
  mock.quitError.mockReturnValueOnce(alert.promise);
  await start();
  mock.window.isMinimized.mockReturnValue(true);
  mock.window.isVisible.mockReturnValue(false);

  expect(quitting().preventDefault).toHaveBeenCalledOnce();
  expect(quitting().preventDefault).toHaveBeenCalledOnce();
  expect(mock.message).toHaveBeenCalledOnce();
  prompt.resolve({ response: -1 });
  await vi.waitFor(() => {
    expect(mock.quitError).toHaveBeenCalledOnce();
  });
  expect(mock.quitError.mock.calls[0]).toMatchObject([
    mock.instances[0],
    {
      type: "error",
      message: "Unable to quit Foom",
      detail: "The quit confirmation could not be shown. Please try again.",
    },
  ]);
  expect(mock.window.restore).toHaveBeenCalledBefore(mock.quitError);
  expect(mock.window.show).toHaveBeenCalledBefore(mock.quitError);
  expect(mock.terminals.shutdown).not.toHaveBeenCalled();
  expect(mock.window.destroy).not.toHaveBeenCalled();
  expect(mock.quit).not.toHaveBeenCalled();

  const signal = mock.quitError.mock.calls[0]?.[1].signal;
  expect(signal?.aborted).toBe(false);
  quitting();
  expect(signal?.aborted).toBe(true);
  alert.resolve({ response: 0 });
  await vi.waitFor(() => {
    expect(mock.quit).toHaveBeenCalledOnce();
  });
  expect(mock.message).toHaveBeenCalledTimes(2);
  expect(mock.terminals.shutdown).toHaveBeenCalledOnce();
});

test("a reload cancellation reports that quit ended and leaves terminals running", async () => {
  mock.terminals.runningCount = 1;
  mock.message.mockResolvedValueOnce({ response: 0, outcome: "owner-reloaded" });
  await start();
  quitting();
  await vi.waitFor(() => {
    expect(mock.quitError).toHaveBeenCalledExactlyOnceWith(
      mock.instances[0],
      expect.objectContaining({
        detail: "Quit was cancelled because the window reloaded. Please try again.",
      }),
    );
  });
  expect(mock.workspace.prepareQuit).not.toHaveBeenCalled();
  expect(mock.terminals.shutdown).not.toHaveBeenCalled();
  expect(mock.quit).not.toHaveBeenCalled();
});

test("confirmed quit waits for termination, suppresses duplicate requests, then destroys the board", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  mock.terminals.runningCount = 2;
  let confirm: (value: { response: number }) => void = () => {};
  let stop: () => void = () => {};
  mock.message.mockReturnValue(
    new Promise((resolve) => {
      confirm = resolve;
    }),
  );
  mock.terminals.shutdown.mockReturnValue(
    new Promise((resolve) => {
      stop = resolve;
    }),
  );
  await start();
  quitting();
  quitting();
  expect(mock.message).toHaveBeenCalledOnce();
  confirm({ response: 1 });
  await vi.waitFor(() => {
    expect(mock.terminals.shutdown).toHaveBeenCalledOnce();
  });
  expect(mock.window.webContents.send).not.toHaveBeenCalledWith("windows:settings-stopping", true);
  quitting();
  expect(mock.message).toHaveBeenCalledOnce();
  expect(mock.window.destroy).not.toHaveBeenCalled();
  expect(mock.flushStorageData).not.toHaveBeenCalled();
  expect(mock.quit).not.toHaveBeenCalled();
  mock.window.destroy.mockImplementationOnce(() => {
    mock.appEvents.get("window-all-closed")?.({ preventDefault: vi.fn() });
    expect(mock.quit).not.toHaveBeenCalled();
  });
  stop();
  await vi.waitFor(() => {
    expect(mock.quit).toHaveBeenCalledOnce();
  });
  expect(mock.workspace.dispose).toHaveBeenCalledBefore(mock.flushStorageData);
  expect(mock.flushStorageData).toHaveBeenCalledBefore(mock.window.destroy);
  expect(mock.window.destroy).toHaveBeenCalledBefore(mock.quit);
  expect(quitting().preventDefault).not.toHaveBeenCalled();
  const close = { preventDefault: vi.fn() };
  mock.windowEvents.get("close")?.(close);
  expect(close.preventDefault).not.toHaveBeenCalled();
});

test("quits without a confirmation when no PTYs are running", async () => {
  await start();
  quitting();
  await vi.waitFor(() => {
    expect(mock.quit).toHaveBeenCalledOnce();
  });
  expect(mock.message).not.toHaveBeenCalled();
  expect(mock.terminals.shutdown).toHaveBeenCalledOnce();
});

test("a dispatched restore requires quit consent before its PTY is admitted", async () => {
  mock.workspace.hasPendingRestores = true;
  await start();
  quitting();
  expect(mock.message).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Quit while terminals are starting?" }),
  );
  expect(mock.terminals.shutdown).not.toHaveBeenCalled();
});

test.each(["success", "failure"])(
  "quit shows progress for a recipe awaiting registration and clears it after shutdown %s",
  async (outcome) => {
    mock.terminals.runningCount = 1;
    mock.terminals.hasRunningSettingsRecipe = true;
    vi.spyOn(mock.terminals, "runningSessions").mockReturnValue([]);
    mock.message.mockResolvedValue({ response: 1 });
    const shutdown = Promise.withResolvers<undefined>();
    mock.terminals.shutdown.mockReturnValue(shutdown.promise);
    await start();
    quitting();
    expect(mock.message).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Quit with 1 terminal running?", sessions: [] }),
    );
    await vi.waitFor(() => {
      expect(mock.terminals.shutdown).toHaveBeenCalledOnce();
    });
    const status = (stopping: boolean) =>
      mock.window.webContents.send.mock.calls.filter(
        ([channel, value]) => channel === "windows:settings-stopping" && value === stopping,
      );
    expect(status(true)).toHaveLength(1);
    expect(status(false)).toHaveLength(0);
    if (outcome === "failure") {
      vi.spyOn(console, "error").mockImplementation(() => {});
      shutdown.reject(new Error("cleanup did not exit"));
    } else shutdown.resolve(undefined);
    await vi.waitFor(() => {
      expect(status(false)).toHaveLength(1);
      if (outcome === "failure") expect(mock.quitError).toHaveBeenCalledOnce();
      else expect(mock.quit).toHaveBeenCalledOnce();
    });
  },
);

test.skipIf(process.platform === "win32").each(["success", "failure"])(
  "a scheduled orphan installer retry waits for committed quit and respects shutdown %s",
  async (outcome) => {
    await start();
    const install = mock.setup.deps?.localAgentInstall;
    if (!install) throw new Error("Missing installer");
    await install("claude");
    const exit = mock.terminals.onExit.mock.calls.at(-1)?.[0];
    mock.terminals.runningCount = 1;
    mock.message.mockResolvedValue({ response: 1 });
    mock.terminals.stop.mockRejectedValueOnce(new Error("Stop failed"));
    const shutdown = Promise.withResolvers<undefined>();
    mock.terminals.shutdown.mockReturnValueOnce(shutdown.promise);
    vi.useFakeTimers();
    try {
      mock.windowEvents.get("render-process-gone")?.({ preventDefault: vi.fn() });
      await vi.advanceTimersByTimeAsync(0);
      expect(mock.terminals.stop).toHaveBeenCalledExactlyOnceWith("local-install");
      quitting();
      await vi.advanceTimersByTimeAsync(2000);
      expect(mock.terminals.shutdown).toHaveBeenCalledOnce();
      expect(mock.terminals.stop).toHaveBeenCalledOnce();
      if (outcome === "failure") {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const retry = Promise.withResolvers<boolean>();
        mock.terminals.stop.mockReturnValueOnce(retry.promise);
        shutdown.reject(new Error("Shutdown failed"));
        await vi.advanceTimersByTimeAsync(1);
        expect(mock.terminals.stop).toHaveBeenCalledTimes(2);
        expect(mock.quit).not.toHaveBeenCalled();
        exit?.("local-install", 129);
        retry.resolve(true);
      } else {
        exit?.("local-install", 129);
        shutdown.resolve(undefined);
      }
      await vi.advanceTimersByTimeAsync(5000);
      if (outcome === "success") {
        expect(mock.quit).toHaveBeenCalledOnce();
        expect(mock.terminals.removeRecipe).toHaveBeenCalledOnce();
        expect(mock.terminals.kill).not.toHaveBeenCalled();
      } else {
        expect(mock.terminals.removeRecipe).toHaveBeenCalledTimes(2);
        expect(mock.workspace.removed).toHaveBeenCalledExactlyOnceWith("local-install");
      }
    } finally {
      vi.useRealTimers();
    }
  },
);

test.each(["cancelled", "confirmed", "failed"] as const)(
  "an owner stop that fails while the quit prompt is open follows the %s decision",
  async (decision) => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    mock.terminals.runningCount = 1;
    const prompt = Promise.withResolvers<{ response: number }>();
    const stop = Promise.withResolvers<boolean>();
    mock.message.mockReturnValueOnce(prompt.promise);
    mock.terminals.stop.mockReturnValueOnce(stop.promise);
    await start();
    const id = await mock.setup.deps?.launchHostRecipe?.({
      host: "worker",
      human: true,
      trustOrigin: "git@forge.test:team/project.git",
    });
    const close = { preventDefault: vi.fn() };
    mock.windowEvents.get("close")?.(close);
    await vi.waitFor(() => {
      expect(mock.terminals.stop).toHaveBeenCalledExactlyOnceWith(id);
    });
    quitting();
    expect(mock.message).toHaveBeenCalledOnce();
    stop.reject(new Error("owner stop failed"));
    await vi.waitFor(() => {
      expect(mock.window.webContents.send).toHaveBeenCalledWith("windows:settings-stopping", false);
    });
    expect(mock.errorBox).not.toHaveBeenCalled();
    expect(mock.terminals.shutdown).not.toHaveBeenCalled();
    expect(mock.terminals.kill).not.toHaveBeenCalled();

    if (decision === "confirmed") {
      prompt.resolve({ response: 1 });
      await vi.waitFor(() => {
        expect(mock.quit).toHaveBeenCalledOnce();
      });
      expect(mock.terminals.shutdown).toHaveBeenCalledOnce();
      expect(mock.errorBox).not.toHaveBeenCalled();
      return;
    }
    if (decision === "failed") {
      vi.spyOn(console, "error").mockImplementation(() => {});
      prompt.reject(new Error("quit prompt failed"));
      await vi.waitFor(() => {
        expect(mock.quitError).toHaveBeenCalledExactlyOnceWith(
          mock.instances[0],
          expect.objectContaining({
            message: "Unable to quit Foom",
            detail: "The quit confirmation could not be shown. Please try again.",
          }),
        );
      });
      expect(mock.terminals.shutdown).not.toHaveBeenCalled();
      return;
    }

    const alert = Promise.withResolvers<{ response: number }>();
    mock.quitError.mockImplementationOnce(() => {
      // Simulate a new Quit delivered while the native error is opening.
      quitting();
      return alert.promise;
    });
    prompt.resolve({ response: 0 });
    await vi.waitFor(() => {
      expect(mock.quitError).toHaveBeenCalledExactlyOnceWith(
        mock.instances[0],
        expect.objectContaining({
          message: "Unable to close window",
          detail: "Could not stop a Settings repair. Please try again.",
        }),
      );
    });
    expect(mock.errorBox).not.toHaveBeenCalled();
    expect(mock.message).toHaveBeenCalledTimes(2);
    expect(mock.quitError.mock.calls[0]?.[1].signal?.aborted).toBe(true);
    expect(mock.quit).not.toHaveBeenCalled();
    expect(mock.terminals.shutdown).not.toHaveBeenCalled();
    alert.resolve({ response: 0 });
    mock.windowEvents.get("close")?.(close);
    await vi.waitFor(() => {
      expect(mock.window.close).toHaveBeenCalledOnce();
    });
    expect(mock.terminals.kill).toHaveBeenCalledExactlyOnceWith(id);
  },
);

test("confirmed quit joins an owner close and keeps progress until shutdown settles", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  mock.terminals.runningCount = 1;
  mock.message.mockResolvedValue({ response: 1 });
  const stop = Promise.withResolvers<boolean>();
  const shutdown = Promise.withResolvers<undefined>();
  mock.terminals.stop.mockReturnValue(stop.promise);
  mock.terminals.shutdown.mockReturnValue(shutdown.promise);
  await start();
  const id = await mock.setup.deps?.launchHostRecipe?.({
    host: "worker",
    human: true,
    trustOrigin: "git@forge.test:team/project.git",
  });
  mock.windowEvents.get("close")?.({ preventDefault: vi.fn() });
  await vi.waitFor(() => {
    expect(mock.terminals.stop).toHaveBeenCalledExactlyOnceWith(id);
  });
  quitting();
  await vi.waitFor(() => {
    expect(mock.message).toHaveResolved();
  });
  expect(mock.terminals.shutdown).not.toHaveBeenCalled();
  stop.resolve(true);
  await vi.waitFor(() => {
    expect(mock.terminals.kill).toHaveBeenCalledExactlyOnceWith(id);
    expect(mock.terminals.shutdown).toHaveBeenCalledOnce();
  });
  const progressEvents = () =>
    mock.window.webContents.send.mock.calls.filter(
      ([channel]) => channel === "windows:settings-stopping",
    );
  expect(progressEvents()).toEqual([["windows:settings-stopping", true]]);
  expect(mock.window.close).not.toHaveBeenCalled();
  shutdown.resolve(undefined);
  await vi.waitFor(() => {
    expect(mock.quit).toHaveBeenCalledOnce();
  });
  expect(progressEvents()).toEqual([
    ["windows:settings-stopping", true],
    ["windows:settings-stopping", false],
  ]);
});

test("only a failed host drain offers a one-time trusted override after stop consent", async () => {
  const { LocalDrainError } = await import("../../../src/main/terminals/terminal-ipc");
  mock.terminals.runningCount = 1;
  mock.terminals.shutdown.mockRejectedValue(new LocalDrainError());
  mock.message.mockResolvedValueOnce({ response: 1 }).mockResolvedValueOnce({ response: 0 });
  await start();
  quitting();
  await vi.waitFor(() => {
    expect(mock.terminals.setLaunchBlocked).toHaveBeenLastCalledWith(false);
  });
  expect(mock.message.mock.calls.map(([content]) => content)).toMatchObject([
    { accept: "Stop all and quit" },
    {
      title: "Couldn’t stop hosted shells",
      detail: "If you quit now, hosted shells will keep running.",
      accept: "Quit anyway",
    },
  ]);
  expect(mock.quitError).not.toHaveBeenCalled();
  expect(mock.quit).not.toHaveBeenCalled();
  expect(mock.workspace.dispose).not.toHaveBeenCalled();
  const answer = Promise.withResolvers<{ response: number }>();
  mock.message.mockResolvedValueOnce({ response: 1 }).mockReturnValueOnce(answer.promise);
  quitting();
  await vi.waitFor(() => {
    expect(mock.message).toHaveBeenCalledTimes(4);
  });
  expect(mock.message).toHaveBeenNthCalledWith(
    3,
    expect.objectContaining({ accept: "Stop all and quit" }),
  );
  expect(mock.message).toHaveBeenNthCalledWith(
    4,
    expect.objectContaining({ accept: "Quit anyway" }),
  );
  expect(mock.terminals.setLaunchBlocked).toHaveBeenLastCalledWith(true);
  quitting();
  expect(mock.quit).not.toHaveBeenCalled();
  answer.resolve({ response: 1 });
  await vi.waitFor(() => {
    expect(mock.quit).toHaveBeenCalledOnce();
  });
  expect(mock.terminals.shutdown).toHaveBeenCalledTimes(2);
  expect(mock.workspace.dispose).toHaveBeenCalledOnce();
  expect(mock.terminals.dispose).toHaveBeenCalledOnce();
  expect(mock.message).toHaveBeenCalledTimes(4);
});

test("an unresolved windowless host gets a trusted owner and can quit after a failed drain", async () => {
  const { LocalDrainError } = await import("../../../src/main/terminals/terminal-ipc");
  await start();
  mock.readyEvents.get("closed")?.();
  mock.terminals.shutdown.mockRejectedValueOnce(new LocalDrainError());
  mock.message.mockResolvedValueOnce({ response: 1 });
  quitting();
  await vi.waitFor(() => {
    expect(mock.quit).toHaveBeenCalledOnce();
  });
  expect(mock.instances).toHaveLength(2);
  expect(mock.message).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ accept: "Quit anyway" }),
  );
});

test.each(["dialog", "shutdown", "hosted"])(
  "keeps the app open and allows retry after %s failure",
  async (failure) => {
    mock.terminals.runningCount = 1;
    const { LocalDrainError } = await import("../../../src/main/terminals/terminal-ipc");
    const error = failure === "hosted" ? new LocalDrainError() : new Error("failed");
    const alert = Promise.withResolvers<{ response: number }>();
    mock.quitError.mockReturnValueOnce(alert.promise);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mock.message.mockResolvedValue({ response: 1 });
    if (failure === "dialog") mock.message.mockRejectedValueOnce(error);
    else mock.terminals.shutdown.mockRejectedValueOnce(error);
    if (failure === "hosted")
      mock.message.mockResolvedValueOnce({ response: 1 }).mockResolvedValueOnce({ response: -1 });
    await start();
    quitting();
    await vi.waitFor(() => {
      expect(mock.quitError).toHaveBeenCalledExactlyOnceWith(
        mock.instances[0],
        expect.objectContaining({
          message: "Unable to quit Foom",
          detail:
            failure === "dialog"
              ? "The quit confirmation could not be shown. Please try again."
              : failure === "hosted"
                ? "Hosted shells may still be running. Unlock the keychain or use a compatible version of Foom, then try again."
                : "Could not stop all terminals. Please try again.",
        }),
      );
    });
    expect(mock.errorBox).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("Unable to quit the application:", error);
    expect(mock.quit).not.toHaveBeenCalled();
    const signal = mock.quitError.mock.calls[0]?.[1].signal;
    expect(signal?.aborted).toBe(false);
    quitting();
    expect(signal?.aborted).toBe(true);
    alert.resolve({ response: 0 });
    await vi.waitFor(() => {
      expect(mock.quit).toHaveBeenCalledOnce();
    });
  },
);

test.each([
  { platform: "darwin", key: "w", meta: true, control: false, alt: false },
  { platform: "darwin", key: "q", meta: true, control: false, alt: false },
  { platform: "linux", key: "q", meta: false, control: true, alt: false },
  { platform: "win32", key: "F4", meta: false, control: false, alt: true },
] as const)(
  "routes the quit shortcut through app.quit ($platform $key)",
  async ({ platform, ...input }) => {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    await start();
    const event = { preventDefault: vi.fn() };
    mock.windowEvents.get("before-input-event")?.(event, {
      type: "keyDown",
      shift: platform === "linux",
      code: input.key === "F4" ? "F4" : `Key${input.key.toUpperCase()}`,
      ...input,
    });
    expect(event.preventDefault).toHaveBeenCalledOnce();
    if (input.key === "w" || input.key === "F4") expect(mock.window.close).toHaveBeenCalledOnce();
    else expect(mock.quit).toHaveBeenCalledOnce();
  },
);

test("defers an already-idle quit until the native close callback has unwound", async () => {
  await start();
  const event = { preventDefault: vi.fn() };
  mock.windowEvents.get("close")?.(event);
  expect(mock.quit).not.toHaveBeenCalled();
  await vi.waitFor(() => {
    expect(mock.quit).toHaveBeenCalledOnce();
  });
});

test("confirmed quit disposes the workspace only after terminals stop", async () => {
  const order: string[] = [];
  mock.terminals.shutdown.mockImplementation(() => {
    order.push("terminals");
    return Promise.resolve();
  });
  mock.workspace.dispose.mockImplementation(() => {
    order.push("workspace");
    return Promise.resolve();
  });
  await start();
  quitting();
  await vi.waitFor(() => {
    expect(mock.quit).toHaveBeenCalledOnce();
  });
  expect(order).toEqual(["terminals", "workspace"]);
});

test("quit without a board reopens a parent for the running-session confirmation", async () => {
  await start();
  mock.readyEvents.get("closed")?.();
  mock.terminals.runningCount = 1;
  quitting();
  await vi.waitFor(() => {
    expect(mock.message).toHaveBeenCalledOnce();
  });
  expect(mock.instances).toHaveLength(2);
  expect(mock.terminals.shutdown).not.toHaveBeenCalled();
});

test("concurrent windowless quit requests share one parent and recover from a failed load", async () => {
  await start();
  mock.readyEvents.get("closed")?.();
  mock.terminals.runningCount = 1;
  const error = new Error("Board failed to load");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  mock.window.loadURL.mockRejectedValueOnce(error);
  quitting();
  quitting();
  await vi.waitFor(() => {
    expect(log).toHaveBeenCalledWith("Unable to quit the application:", error);
  });
  expect(mock.instances).toHaveLength(2);
  expect(mock.errorBox).not.toHaveBeenCalled();
  expect(mock.terminals.shutdown).not.toHaveBeenCalled();
  mock.message.mockResolvedValueOnce({ response: 1 });
  quitting();
  await vi.waitFor(() => {
    expect(mock.quit).toHaveBeenCalledOnce();
  });
});

test("windowless idle quit never loads a board", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  await start();
  mock.readyEvents.get("closed")?.();
  mock.window.loadURL.mockImplementation(() => new Promise(() => {}));
  quitting();
  await vi.waitFor(() => {
    expect(mock.quit).toHaveBeenCalledOnce();
  });
  expect(mock.instances).toHaveLength(1);
  expect(mock.terminals.setLaunchBlocked).toHaveBeenCalledBefore(mock.terminals.shutdown);
  expect(mock.workspace.pauseRestoresForQuit).toHaveBeenCalledBefore(mock.terminals.shutdown);
});

test.each(["board load", "preview registry"] as const)(
  "windowless quit retries after a stalled %s",
  async (stage) => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    vi.spyOn(console, "error").mockImplementation(() => {});
    await start();
    mock.readyEvents.get("closed")?.();
    mock.terminals.runningCount = 1;
    const stalled = Promise.withResolvers<undefined>();
    (stage === "board load" ? mock.window.loadURL : previewMock.restore).mockReturnValueOnce(
      stalled.promise,
    );
    vi.useFakeTimers();
    try {
      quitting();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mock.window.destroy).toHaveBeenCalledOnce();
      expect(mock.terminals.shutdown).not.toHaveBeenCalled();
      expect(mock.message).not.toHaveBeenCalled();
      expect(mock.quit).not.toHaveBeenCalled();
      // The BrowserWindow mock leaves emitting closed up to the test.
      mock.readyEvents.get("closed")?.();
      quitting();
      await vi.advanceTimersByTimeAsync(0);
      expect(mock.message).toHaveBeenCalledOnce();
      expect(mock.instances).toHaveLength(3);
      const loads = mock.window.loadURL.mock.calls.length;
      stalled.resolve(undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(mock.window.loadURL).toHaveBeenCalledTimes(loads);
    } finally {
      vi.useRealTimers();
    }
  },
);

test("quit retries preview persistence without repeating terminal shutdown or session saves", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  await start();
  const host = previewMock.hosts.at(-1);
  if (!host) throw new Error("Missing preview host");
  host.dispose.mockRejectedValueOnce(new Error("Preview registry write failed"));
  quitting();
  await vi.waitFor(() => {
    expect(mock.quitError).toHaveBeenCalledExactlyOnceWith(
      mock.instances[0],
      expect.objectContaining({
        message: "Unable to quit Foom",
        detail:
          "Could not finish shutting down previews. Terminals have stopped and new terminals cannot start. Please try quitting again.",
      }),
    );
  });
  expect(mock.terminals.shutdown).toHaveBeenCalledOnce();
  expect(mock.workspace.dispose).not.toHaveBeenCalled();
  expect(mock.quit).not.toHaveBeenCalled();

  quitting();
  await vi.waitFor(() => {
    expect(mock.quit).toHaveBeenCalledOnce();
  });
  expect(host.dispose.mock.calls).toEqual([[true], [true]]);
  expect(mock.workspace.prepareQuit).toHaveBeenCalledOnce();
  expect(mock.terminals.shutdown).toHaveBeenCalledOnce();
  expect(mock.workspace.dispose).toHaveBeenCalledOnce();
});

test("quit can dispose the workspace while worktree cleanup's preview write is stalled", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  await start();
  const host = previewMock.hosts.at(-1);
  const deps = mock.workspace.deps;
  if (!host || !deps?.prepareWorktreeRemoval) throw new Error("Missing worktree preview lifecycle");
  // A removal write is already in flight, and the final save queues behind it.
  const write = Promise.withResolvers<undefined>();
  vi.mocked(host.closeWorktree).mockReturnValueOnce(write.promise);
  host.dispose.mockReturnValueOnce(write.promise);
  const removeWorktree = vi.fn();
  const cleanup = deps.prepareWorktreeRemoval(process.cwd()).then(
    (release) => {
      removeWorktree();
      release();
    },
    () => {},
  );
  mock.workspace.dispose.mockReturnValueOnce(cleanup);
  await vi.waitFor(() => {
    expect(host.closeWorktree).toHaveBeenCalledOnce();
  });
  vi.useFakeTimers();
  try {
    quitting();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(mock.quit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(mock.workspace.dispose).toHaveBeenCalledOnce();
    expect(mock.quit).toHaveBeenCalledOnce();
    expect(removeWorktree).not.toHaveBeenCalled();
  } finally {
    // A late write must also leave the checkout in place after shutdown.
    write.resolve(undefined);
    await cleanup;
    await vi.advanceTimersByTimeAsync(2);
    vi.useRealTimers();
  }
  expect(removeWorktree).not.toHaveBeenCalled();
});

test("quit reports stalled native preview teardown and finishes after the shared deadline", async () => {
  const warning = "Preview shutdown timed out during quit. Some previews may not be restored.";
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  await start();
  mock.terminals.runningCount = 1;
  mock.message.mockResolvedValueOnce({ response: 1 });
  const host = previewMock.hosts.at(-1);
  if (!host) throw new Error("Missing preview host");
  host.dispose.mockReturnValueOnce(new Promise<void>(() => {}));
  vi.useFakeTimers();
  try {
    quitting();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(host.dispose).toHaveBeenCalledExactlyOnceWith(true);
    expect(mock.terminals.shutdown).toHaveBeenCalledBefore(host.dispose);
    expect(mock.quit).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalledWith(warning);
    await vi.advanceTimersByTimeAsync(2);
    expect(log).toHaveBeenCalledWith(warning);
    expect(mock.workspace.dispose).toHaveBeenCalledOnce();
    expect(mock.quit).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});
