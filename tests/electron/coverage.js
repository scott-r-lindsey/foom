const { appendFileSync, readFileSync } = require("node:fs");
const { Session } = require("node:inspector");
const { basename, join, resolve } = require("node:path");
const { pathToFileURL } = require("node:url");

function bootstrap(directory, file) {
  if (!directory) return [];
  const suite = basename(file);
  if (!/^[a-z-]+\.test\.js$/.test(suite)) throw new Error("Expected an Electron suite worker");
  const output = resolve(directory, `${suite}.jsonl`);
  return [
    `require(${JSON.stringify(__filename)}).install(require("electron"), ${JSON.stringify(output)});`,
  ];
}

const windows = new Map([
  ["app://bundle/renderer.js", "renderer/renderer.js"],
  ["app://confirmation/confirmation.js", "renderer/confirmation.js"],
  ...["confirmation", "preload", "settings"].map((name) => [
    `foom-coverage://preload/${name}.js`,
    `preload/${name}.js`,
  ]),
]);

// Run inside the fixture's main process before any application modules load.
// Retain only build-relative names and offsets, never page sources or arbitrary URLs.
function install({ app }, output) {
  const build = join(app.getAppPath(), "build");
  const prefix = pathToFileURL(build).href + "/";
  const record = (entry) => appendFileSync(output, JSON.stringify(entry) + "\n");
  function recordRanges(file, functions, offset = 0) {
    record({
      file,
      ranges: functions.flatMap((fn) =>
        fn.ranges.map(({ startOffset, endOffset, count }) => [
          startOffset - offset,
          endOffset - offset,
          count > 0,
        ]),
      ),
    });
  }
  const main = new Session();
  main.connect();
  main.post("Profiler.enable");
  main.post("Profiler.startPreciseCoverage", { callCount: false, detailed: false });
  app.once("quit", () => {
    main.post("Profiler.takePreciseCoverage", (error, data) => {
      if (error) throw error;
      // tsc emits one file per module. A positive script count proves execution.
      record({
        main: data.result
          .filter(
            ({ url, functions }) =>
              url.startsWith(prefix) &&
              url.endsWith(".js") &&
              functions.some((fn) => fn.ranges[0].count > 0),
          )
          .map(({ url }) => url.slice(prefix.length)),
      });
    });
    main.disconnect();
  });

  // Closing a window can release its debugger target before the destroyed event.
  // Keep earlier snapshots. Other profiler errors invalidate the capture.
  function failed(contents, error) {
    if (
      contents.isDestroyed() ||
      error.message === "target closed while handling command" ||
      error.message === "No target available"
    )
      return;
    console.error("Electron coverage capture failed", error);
    record({ failed: true });
  }
  const collectors = new Set();
  app.captureElectronCoverage = () => Promise.all([...collectors].map((take) => take()));
  app.on("browser-window-created", (_, window) => {
    const contents = window.webContents;
    // Offscreen decision snapshots deliberately disable JavaScript and DevTools.
    if (contents.isOffscreen()) return;
    const client = contents.debugger;
    client.attach("1.3");
    const start = Promise.all([
      client.sendCommand("Debugger.enable"),
      client.sendCommand("Profiler.enable"),
      client.sendCommand("Profiler.startPreciseCoverage", { callCount: true, detailed: true }),
    ]).catch((error) => failed(contents, error));
    const offsets = new Map();
    async function take() {
      try {
        await start;
        const { result } = await client.sendCommand("Profiler.takePreciseCoverage");
        for (const { url, scriptId, functions } of result) {
          const file = windows.get(url);
          if (!file) continue;
          // Sandboxed preload offsets include Electron's injected function wrapper.
          if (file.startsWith("preload/") && !offsets.has(scriptId)) {
            const { scriptSource } = await client.sendCommand("Debugger.getScriptSource", {
              scriptId,
            });
            const offset = scriptSource.indexOf(readFileSync(join(build, file), "utf8"));
            if (offset < 0) throw new Error("Unexpected sandbox wrapper");
            offsets.set(scriptId, offset);
          }
          const offset = offsets.get(scriptId) ?? 0;
          recordRanges(file, functions, offset);
        }
      } catch (error) {
        failed(contents, error);
      }
    }
    collectors.add(take);
    contents.once("destroyed", () => collectors.delete(take));
    contents.on("did-finish-load", take);
    window.on("hide", take);
  });

  // Preview WebContentsViews use their own debugger during navigation tests.
  // Sample the two single-entry scripts only after load, releasing it immediately.
  app.on("web-contents-created", (_, contents) => {
    contents.on("did-finish-load", async () => {
      if (contents.isOffscreen() || !contents.getURL().startsWith("foom-preview://")) return;
      const client = contents.debugger;
      if (client.isAttached()) return;
      try {
        client.attach("1.3");
        await client.sendCommand("Profiler.enable");
        const { result } = await client.sendCommand("Profiler.getBestEffortCoverage");
        for (const { url, functions } of result) {
          if (!url.startsWith("foom-preview://")) continue;
          const path = new URL(url).pathname;
          const file =
            path === "/__foom__/markdown.js"
              ? "preview/markdown.js"
              : path === "/search.js"
                ? "manual/search.js"
                : undefined;
          if (file && functions[0]?.ranges[0].count > 0) recordRanges(file, functions);
        }
      } catch (error) {
        failed(contents, error);
      } finally {
        if (!contents.isDestroyed() && client.isAttached()) client.detach();
      }
    });
  });
}

module.exports = { bootstrap, install };
