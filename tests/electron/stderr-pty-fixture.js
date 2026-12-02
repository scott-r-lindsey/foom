// Loaded by the fixture Electron before Foom main. The parent owns the PTY master.
const { app, dialog } = require("electron");
const { once } = require("node:events");
const path = require("node:path");
const os = require("node:os");
const { guardAgentProbes } = require("./agent-isolation.js");

const home = process.env.HOME;
app.setPath("home", home);
const userInfo = os.userInfo;
os.userInfo = (...args) => ({ ...userInfo(...args), shell: process.env.SHELL });
guardAgentProbes([home], path.join(home, "probes.log"));

const dialogs = [];
dialog.showErrorBox = (title) => dialogs.push(title);
app.once("browser-window-created", (_event, window) => {
  window.webContents.once("did-finish-load", async () => {
    try {
      const closed = once(process.stdin, "data");
      process.stdout.write("close PTY\n");
      await closed;
      // Observe the actual tty error even if a regressed guard throws in its listener.
      const failed = new Promise((resolve) =>
        process.stderr.prependOnceListener("error", (error) => resolve(error.code)),
      );
      console.warn("Fixture host warning");
      const code = await failed;
      console.warn("Repeated fixture host warning");
      const terminals = await window.webContents.executeJavaScript(
        "window.desktop.workspace().then(workspace => workspace.terminals.length)",
      );
      process.stdout.write(
        JSON.stringify({ tty: process.stderr.isTTY, code, terminals, dialogs }) + "\n",
      );
      app.quit();
    } catch (error) {
      process.stdout.write(String(error) + "\n");
      app.exit(1);
    }
  });
});
