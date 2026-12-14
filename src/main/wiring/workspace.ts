import { locationId, metadataName } from "../control/metadata";
import { hostsForStore } from "../setup/hosts";
import type { BrowserWindow } from "electron";
import { app, clipboard, Notification, powerMonitor, shell } from "electron";
import { realpath } from "node:fs/promises";
import * as path from "node:path";
import { HookReceiver } from "../agents/hook-receiver";
import { ProbeNotices } from "../agents/probe-notices";
import { setupOffers } from "../agents/setup-offers";
import { ForgeTracking } from "../control/forge-tracking";
import { ManualMcp } from "../control/manual-mcp";
import { ControlRuntime } from "../control/runtime";
import { evaluateRules } from "../evaluator/evaluator";
import { VerdictLog } from "../evaluator/verdict-log";
import {
  decisionPreview,
  decisionPreviewPlacement,
  previewBackend,
  resolveDecisionDocument,
} from "../previews/control-backend";
import { buildLaunchEnvironment } from "../launch-environment";
import { inheritedEnvironment } from "../inherited-environment";
import { attachTerminal } from "../terminals/terminal-ipc";
import { InventoryWatch } from "../workspace/inventory-watch";
import { SessionStore } from "../workspace/session-store";
import { Workspace } from "../workspace/workspace";
import type { SidebarChange } from "../../shared/workspace";
import type { ApplicationWiring } from "./application-wiring";

export async function initializeWorkspace(
  wiring: ApplicationWiring,
  window: BrowserWindow,
): Promise<void> {
  const hosts = hostsForStore(
    wiring.settings,
    wiring.worktrees.listRepositories.bind(wiring.worktrees),
    app.getVersion(),
    (dispose) => {
      app.once("will-quit", dispose);
    },
  );
  // Terminal events and state updates only arrive after both objects exist.
  if (!wiring.initialized)
    wiring.terminals = attachTerminal(
      window,
      {
        onOutput: (id) => {
          wiring.workspace.output(id);
        },
        onEvidence: (id, evidence) => {
          void wiring.workspace.evidence(id, evidence);
        },
        onQuiet: (id) => void wiring.workspace.quiet(id),
        onForeground: (id, name) => {
          wiring.workspace.foreground(id, name);
        },
        onShellState: (id, state) => {
          wiring.workspace.shellState(id, state);
        },
        onExit: (id, code) => void wiring.workspace.exited(id, code),
        onInput: (id) => {
          wiring.workspace.input(id);
        },
        onRemoved: (id) => {
          wiring.views.forgetSettings(id);
          wiring.workspace.removed(id);
          void hosts.setupAgentExited(id, !wiring.quitting);
        },
      },
      (contents, id) => {
        const entry = [...wiring.windows.values()].find(
          (entry) => entry.window.webContents === contents,
        );
        if (!entry) {
          const settings = wiring.settingsEntry;
          return (
            settings?.window.webContents === contents &&
            wiring.views.ownsSettings(id, settings.window.id)
          );
        }
        if (wiring.workspace.isSettingsTerminal(id))
          return wiring.views.ownsSettings(id, entry.window.id);
        const accepted = wiring.views.claim(id, entry.window.id);
        if (accepted) wiring.publishViews();
        return accepted;
      },
      () =>
        buildLaunchEnvironment({
          layers: wiring.environment.layers("shell"),
          base: inheritedEnvironment(),
        }).env,
      () => wiring.settings.get().copyOnSelect,
      wiring.settings.profileTag(),
      () => wiring.settings.get().terminalClipboardWrites,
      (id) => wiring.views.ownsSettings(id, window.id),
    );
  else wiring.terminals.addWindow(window, (id) => wiring.views.ownsSettings(id, window.id));
  if (!wiring.initialized) {
    // A process can exit before its creation reply registers workspace ownership.
    wiring.terminals.onExit((id) => {
      void hosts.setupAgentExited(id, !wiring.quitting);
    });
    wiring.audio.setWakeChanged(() => {
      wiring.terminals.recheckWake(true);
    });
    // Reattach starts from the saved palette, before any retained session opens.
    wiring.applyTerminalThemeSettings();
    await setupOffers.load(app.getPath("userData"));
    if (wiring.settings.get().agyPluginOfferAnswered && !setupOffers.answered("agy"))
      await setupOffers.answer("agy");
    if (
      wiring.settings.get().setupComplete &&
      wiring.settings.get().showPullRequests === undefined
    ) {
      const loggedIn = await wiring.forgeRuntime.available();
      await wiring.settings.update({ showPullRequests: loggedIn });
    }
    let controlRuntime: ControlRuntime | undefined;
    const renderDecisionPreview = decisionPreview();
    const placeDecisionPreview = decisionPreviewPlacement(
      wiring.previewHosts,
      wiring.previewPlacements,
    );
    // Reading a crashed renderer's main frame throws. Skip it so terminal
    // exit and removal can still reach the surviving boards.
    const canNotify = (owner: BrowserWindow) =>
      !owner.webContents.isDestroyed() && !owner.webContents.isCrashed();
    const notifyWindows = (localOnly?: boolean, change?: SidebarChange) => {
      for (const entry of wiring.windows.values())
        if (canNotify(entry.window)) entry.workspaceIpc.sendChanged(localOnly, change);
      if (change && change.cause !== "git") return;
      const settings = wiring.settingsEntry?.window;
      if (settings && canNotify(settings)) settings.webContents.send("workspace:changed");
    };
    const forge = await ForgeTracking.open(
      app.getPath("userData"),
      async (tree, orchestrator) => {
        if (!wiring.worktrees.listRepositories().some((repo) => repo.path === tree.repository))
          return undefined;
        if (tree.remoteCheckout)
          return hostsForStore(
            wiring.settings,
            wiring.worktrees.listRepositories.bind(wiring.worktrees),
            app.getVersion(),
          ).inspectForge(tree);
        if (tree.path.startsWith("/foom-remote/")) return undefined;
        const owned = (await wiring.worktrees.listWorktrees(tree.repository)).find(
          (row) => row.path === tree.path,
        );
        if (
          !owned ||
          (orchestrator && !owned.managed) ||
          (wiring.worktrees.reviewBranch(tree.repository, tree.path) ?? owned.branch) !==
            tree.branch ||
          (await wiring.worktrees.launchIdentity(tree.repository, tree.path, "forge")) !==
            tree.identity
        )
          return undefined;
        const remote = await wiring.worktrees.forgeRemote(tree.repository);
        return remote && owned.head ? { remote, head: owned.head } : undefined;
      },
      (tree) => {
        controlRuntime?.board?.observe();
        controlRuntime?.service.boardChanged();
        if (tree) wiring.workspace.forgeChanged(tree.repository, tree.path);
        else if (tree === null) notifyWindows(true, { cause: "decisions" });
        else wiring.workspace.refresh();
      },
      wiring.forgeRuntime.provider,
      async (id) => {
        const repository = wiring.worktrees
          .listRepositories()
          .find((row) => locationId(row.path) === id);
        return repository && wiring.worktrees.forgeRemote(repository.path);
      },
    ).catch(() => undefined);
    powerMonitor.on("suspend", () => {
      wiring.forgeRuntime.pause("sleep", true);
      forge?.pause("sleep", true);
    });
    powerMonitor.on("resume", () => {
      wiring.forgeRuntime.pause("sleep", false);
      forge?.pause("sleep", false);
    });
    powerMonitor.on("lock-screen", () => {
      wiring.forgeRuntime.pause("lock", true);
      forge?.pause("lock", true);
    });
    powerMonitor.on("unlock-screen", () => {
      wiring.forgeRuntime.pause("lock", false);
      forge?.pause("lock", false);
    });
    if (forge) {
      wiring.forgeRuntime.onInvalidate = () => {
        forge.invalidate();
      };
      forge.onCompleted = (tree, pr) => {
        const preferences = wiring.settings.get();
        if (
          !preferences.showPullRequests ||
          !preferences.sound.alerts ||
          preferences.sound.muted ||
          !Notification.isSupported()
        )
          return;
        const active = wiring.workspace
          .snapshot()
          .terminals.some(
            (row) =>
              row.worktree === tree.path &&
              row.kind === "agent" &&
              !row.exited &&
              (row.execution
                ? row.execution.phase === "working" || row.execution.phase === "starting"
                : row.state === null || row.state.state === "working"),
          );
        if (!pr.checks || (pr.checks.failed === 0 && active)) return;
        const notice = new Notification({
          title: `${pr.requestLabel ?? "Pull request"} ${pr.numberPrefix ?? "#"}${String(pr.number)}`,
          body:
            pr.checks.failed > 0 ? `${String(pr.checks.failed)} checks failed` : "Checks passed",
          silent: true,
        });
        notice.on("click", () => {
          const target =
            [...wiring.windows.values()].find(({ window }) => window.isFocused()) ??
            wiring.windows.values().next().value;
          if (!target) return;
          if (target.window.isMinimized()) target.window.restore();
          target.window.show();
          target.window.focus();
          target.window.webContents.send("workspace:focus-worktree", tree.path);
        });
        notice.show();
      };
    }
    const probeNotices = new ProbeNotices(app.getPath("userData"));
    wiring.workspace = new Workspace({
      listenForManual: () => ManualMcp.listen(wiring.suggestHost),
      evaluateProbe: evaluateRules,
      openExternal: (url) => shell.openExternal(url),
      pluginStagingRoot: app.getPath("userData"),
      ...(forge === undefined ? {} : { forge }),
      hosts,
      worktrees: wiring.worktrees,
      watcher: new InventoryWatch(
        (repository, common) => wiring.worktrees.watchPaths(repository, common),
        (repository, refsOnly) => {
          wiring.worktrees.invalidateDisplay(repository, refsOnly);
          wiring.workspace.refresh(repository);
        },
        undefined,
        (repository, refsOnly) => {
          wiring.worktrees.invalidateDisplay(repository, refsOnly);
          wiring.workspace.invalidateInventory(repository);
        },
      ),
      terminals: wiring.terminals,
      focused: (id) => wiring.audio.isFocused(id),
      agentPluginDirectory: app.getPath("userData"),
      sessions: new SessionStore(app.getPath("userData")),
      copyText: (text) => clipboard.writeText(text),
      acknowledgeAgyPluginOffer: async () => {
        await wiring.settings.update({ agyPluginOfferAnswered: true });
      },
      // Local rules classify each terminal; the log stores verdict metadata only.
      verdicts: new VerdictLog(app.getPath("userData")),
      config: {
        status: () => wiring.config.refresh(),
        probeNotice: probeNotices.first.bind(probeNotices),
        root: wiring.configRoot,
        cliDirectory: path
          .join(__dirname, "../../console")
          .replace("app.asar", "app.asar.unpacked"),
        check: async () => {
          if (!wiring.config.ready) throw new Error("Foom config is unavailable");
          if (await wiring.worktrees.managesPath(wiring.configRoot))
            throw new Error("Foom config cannot be inside a repository Foom manages");
        },
      },
      control: () =>
        ControlRuntime.start(
          app.getPath("userData"),
          () => wiring.workspace.snapshot().terminals,
          {
            repository: (path) =>
              wiring.worktrees.listRepositories().find((entry) => entry.path === path)?.path,
            approve: wiring.requestPairing,
          },
          wiring.workspace.orchestration,
          (id, state) => {
            wiring.workspace.mcpConnectionChanged(id, state);
          },
          () => {
            wiring.workspace.refresh();
          },
          previewBackend(
            wiring.previewHosts,
            wiring.previewPlacements,
            (id) => {
              const owner = wiring.views.owner(id);
              return (
                (owner === undefined ? undefined : wiring.windows.get(owner)) ??
                [...wiring.windows.values()].find(({ window }) => window.isFocused()) ??
                wiring.windows.values().next().value
              )?.window.id;
            },
            (id) =>
              wiring.workspace.snapshot().terminals.find((row) => row.id === id)?.agent ?? "agent",
          ),
          () =>
            wiring.worktrees.listRepositories().map((repo) => ({
              id: locationId(repo.path),
              name: metadataName(path.basename(repo.path)),
            })),
          {
            subjectsChanged: (subjects) => forge?.watchDecisions(subjects),
            forgeRevision: () => forge?.revision() ?? 0,
            forge: (repository, number, after) => {
              const pr = forge?.readDecision(repository, number, after);
              return pr && { headSha: pr.headSha, checks: pr.requiredChecks };
            },
            preview: async (preview, windowId) => {
              const repo = wiring.worktrees
                .listRepositories()
                .find((row) => locationId(row.path) === preview.repository);
              if (!repo) return null;
              const root =
                preview.relativeTo === "repository"
                  ? repo.path
                  : (await wiring.worktrees.listWorktrees(repo.path).catch(() => [])).find(
                      (row) => locationId(row.path) === preview.worktree,
                    )?.path;
              if (!root) return null;
              if (windowId === undefined) return renderDecisionPreview(root, preview.path);
              const document = await resolveDecisionDocument(root, preview.path);
              if (!document) return null;
              return placeDecisionPreview(windowId, document.root, document.relative);
            },
          },
          wiring.workspace.dispatcherHost,
        ).then((runtime) => {
          controlRuntime = runtime;
          runtime.board?.observe();
          forge?.watchDecisions(runtime.board?.pendingSubjects() ?? []);
          wiring.agentPreviews = runtime.service.previews;
          return runtime;
        }),
      dialog: wiring.requestTrusted,
      placeChild: (id, parentId) => {
        const owner = wiring.views.owner(parentId);
        const target =
          (owner === undefined ? undefined : wiring.windows.get(owner)) ??
          [...wiring.windows.values()].find(({ window }) => window.isFocused()) ??
          wiring.windows.values().next().value;
        target?.window.webContents.send("app-menu:session", id, true);
      },
      reveal: (id) => {
        wiring.revealSession(id);
      },
      receiver: () => HookReceiver.listen((signal) => void wiring.workspace.hook(signal)),
      environment: (target) => wiring.environment.layers(target),
      prepareWorktreeRemoval: async (worktree) => {
        const signal = wiring.previewRemovalSignal;
        signal.throwIfAborted();
        const canonical = await realpath(worktree);
        signal.throwIfAborted();
        wiring.removingPreviewWorktrees.add(canonical);
        const release = () => {
          wiring.removingPreviewWorktrees.delete(canonical);
        };
        let stopWaiting = () => {};
        const shutdown = new Promise<never>((_resolve, reject) => {
          stopWaiting = () => {
            reject(new Error("Preview shutdown interrupted worktree removal"));
          };
          signal.addEventListener("abort", stopWaiting, { once: true });
        });
        try {
          const closing = Promise.all(
            [...wiring.previewHosts.values()].map((host) => host.closeWorktree(canonical)),
          );
          await Promise.race([closing, shutdown]);
          return release;
        } catch (error) {
          release();
          throw error;
        } finally {
          signal.removeEventListener("abort", stopWaiting);
        }
      },
      onChange: (localOnly, change) => {
        notifyWindows(localOnly, change);
        if (change?.cause === "forge") return;
        for (const host of wiring.previewHosts.values())
          void host.reconcile().catch(() => {
            console.warn("Unable to reconcile previews");
          });
        wiring.attention();
      },
      onExecution: (event) => {
        for (const entry of wiring.windows.values())
          if (canNotify(entry.window)) entry.workspaceIpc.sendExecution(event);
      },
      onState: (state) => {
        for (const entry of wiring.windows.values())
          if (canNotify(entry.window)) entry.workspaceIpc.sendState(state);
        wiring.attention();
      },
    });
    if (!app.commandLine.hasSwitch("foom-disposable")) {
      const settings = wiring.settings;
      await wiring.terminals.initializeShells({
        profile: app.getPath("userData"),
        version: app.getVersion(),
        cipher: wiring.localCipher(),
        enabled: () =>
          settings.get().persistentShells === true && settings.get().localHostAvailable === true,
        available: (value) => {
          settings.setLocalHostAvailable(value);
        },
      });
    }
    await wiring.workspace.restore();
    wiring.terminals.resumeShells();
    wiring.initialized = true;
  }
}
