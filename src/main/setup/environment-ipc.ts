import { ipcMain } from "electron";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import type { WindowIpc } from "../window/window-ipc";
import type { EnvironmentStore } from "./environment";

const APP_URL = "app://bundle/index.html";

/**
 * Renderer access to Environment settings. The store validates every payload and
 * replies with names, plain values and masked secrets only; errors never carry values.
 */
export function attachEnvironment(
  window: BrowserWindow,
  store: Pick<EnvironmentStore, "state" | "save" | "remove" | "readShell" | "import">,
  onChange: () => void = () => undefined,
  ipc: WindowIpc = ipcMain,
  url = APP_URL,
  write: <T>(work: () => Promise<T>) => Promise<T> = (work) => work(),
  acceptsActions: (channel: string) => boolean = () => true,
): { dispose(): void } {
  const contents = window.webContents;
  const trusted = (event: IpcMainInvokeEvent) =>
    event.sender === contents &&
    event.senderFrame !== null &&
    event.senderFrame === event.sender.mainFrame &&
    event.senderFrame.url === url;
  const changed = async (result: Promise<unknown>) => {
    await result;
    onChange();
    return store.state(url !== APP_URL);
  };
  const handlers = new Map<
    string,
    { args: readonly number[]; run: (...args: unknown[]) => unknown }
  >([
    ["environment:state", { args: [0], run: () => store.state(url !== APP_URL) }],
    [
      "environment:save",
      {
        args: [1],
        run: (change) =>
          write(async () => {
            const saved = await store.save(change, url !== APP_URL);
            onChange();
            return saved;
          }),
      },
    ],
    [
      "environment:remove",
      {
        args: [2, 3],
        run: (scope, name, revision) => write(() => changed(store.remove(scope, name, revision))),
      },
    ],
    ["environment:read-shell", { args: [0], run: () => store.readShell() }],
    [
      "environment:import",
      { args: [1], run: (names) => write(() => changed(store.import(names))) },
    ],
  ]);
  for (const [channel, handler] of handlers)
    ipc.handle(channel, (event, ...args: unknown[]) => {
      if (!trusted(event) || !acceptsActions(channel)) throw new Error("Untrusted IPC sender");
      if (!handler.args.includes(args.length)) throw new Error("Invalid environment arguments");
      return handler.run(...args);
    });
  return {
    dispose() {
      for (const channel of handlers.keys()) ipc.removeHandler(channel);
    },
  };
}
