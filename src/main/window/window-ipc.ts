import { capabilityError } from "../../shared/application-errors";
import { ipcMain } from "electron";
import type { IpcMainInvokeEvent, WebContents } from "electron";

type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;
export interface WindowIpc {
  handle(channel: string, handler: Handler): void;
  removeHandler(channel: string): void;
}

/** One app-level dispatcher per channel; registration never grants frame/page trust. */
export class WindowIpcRouter {
  private readonly channels = new Map<
    string,
    Map<WebContents, { handler: Handler; url: string }>
  >();

  forWindow(contents: WebContents, url = "app://bundle/index.html"): WindowIpc {
    return {
      handle: (channel, handler) => {
        let handlers = this.channels.get(channel);
        if (!handlers) {
          handlers = new Map();
          this.channels.set(channel, handlers);
          ipcMain.handle(channel, (event, ...args: unknown[]) => {
            const reject = (error: unknown): never => {
              throw capabilityError(error);
            };
            try {
              const target = this.channels.get(channel)?.get(event.sender);
              if (
                !target ||
                !event.senderFrame ||
                event.senderFrame !== event.sender.mainFrame ||
                event.senderFrame.url !== target.url
              )
                throw new Error("Untrusted IPC sender");
              const result = target.handler(event, ...args);
              return result instanceof Promise ? result.catch(reject) : result;
            } catch (error) {
              return reject(error);
            }
          });
        }
        if (handlers.has(contents)) throw new Error("Duplicate window IPC registration");
        handlers.set(contents, { handler, url });
      },
      removeHandler: (channel) => {
        const handlers = this.channels.get(channel);
        if (!handlers?.delete(contents)) return;
        if (!handlers.size) {
          this.channels.delete(channel);
          ipcMain.removeHandler(channel);
        }
      },
    };
  }
}
