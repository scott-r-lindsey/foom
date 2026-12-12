const { createHash } = require("node:crypto");
const { appendFileSync, writeFileSync } = require("node:fs");
const { Session } = require("node:inspector");
const { basename, join, resolve } = require("node:path");
const { pathToFileURL } = require("node:url");

function bootstrap(directory, file) {
  if (!directory) return [];
  const suite = basename(file);
  if (!/^[a-z-]+\.test\.js$/.test(suite)) throw new Error("Expected an Electron suite worker");
  const output = resolve(directory, suite);
  return [
    `require(${JSON.stringify(__filename)}).install(require("electron"), ${JSON.stringify(output)});`,
  ];
}

// The worker records the processes it started independently of their coverage.
// A process that exits before writing any records must still be accounted for.
function expectLaunch(pid, windowless = false) {
  const prefix = resolve(process.env.FOOM_ELECTRON_COVERAGE, basename(process.argv[1]));
  appendFileSync(prefix + ".launches", JSON.stringify({ pid, windowless }) + "\n");
}

function recorder(prefix, pid) {
  const path = `${prefix}.${pid}.jsonl`;
  writeFileSync(path, "", { flag: "wx" });
  const hash = createHash("sha256");
  return {
    record(entry) {
      const line = JSON.stringify(entry) + "\n";
      appendFileSync(path, line);
      hash.update(line);
    },
    complete() {
      appendFileSync(path, JSON.stringify({ pid, sha256: hash.digest("hex") }) + "\n");
    },
  };
}

const windows = new Map([
  ["app://bundle/renderer.js", "renderer/renderer.js"],
  ["app://confirmation/confirmation.js", "renderer/confirmation.js"],
  ...["confirmation", "preload", "settings"].map((name) => [
    `foom-coverage://preload/${name}.js`,
    `preload/${name}.js`,
  ]),
]);

// The first range describes the function. Later ranges are blocks, which
// cannot prove a call. The script/CommonJS wrapper starts at offset zero.
function calls(functions) {
  return functions.flatMap(({ ranges: [range] }) =>
    range.count > 0 && range.startOffset > 0 ? [[range.startOffset, range.endOffset]] : [],
  );
}

// Run inside the fixture's main process before any application modules load.
// Retain only build-relative names and offsets, never page sources or arbitrary URLs.
function install({ app }, output) {
  const build = join(app.getAppPath(), "build");
  const prefix = pathToFileURL(build).href + "/";
  const { record, complete } = recorder(output, process.pid);
  const main = new Session();
  main.connect();
  main.post("Profiler.enable");
  app.once("coverage-entry", () => {
    main.post("Profiler.startPreciseCoverage", { callCount: true, detailed: false });
  });
  let startupMain;
  const pending = new Set();
  function sampleMain(startup) {
    main.post("Profiler.takePreciseCoverage", (error, data) => {
      if (error) throw error;
      const paths = data.result
        .filter(
          ({ url, functions }) =>
            url.startsWith(prefix) && url.endsWith(".js") && calls(functions).length,
        )
        .map(({ url }) => url.slice(prefix.length));
      if (startup) startupMain = paths;
      else {
        for (const script of pending) record(script);
        record({ main: paths, startupMain });
        complete();
      }
    });
  }
  app.once("quit", () => {
    sampleMain(false);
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
    // Sandboxed preloads may run before the profiler starts. Keep their
    // sourceURL when the debugger reports the already parsed script.
    const parsed = new Map();
    const reset = new Set();

    client.on("message", (_, method, params) => {
      if (method === "Debugger.scriptParsed") {
        const file = windows.get(params.url);
        if (file?.startsWith("preload/")) record({ bundle: file });
        else if (file) {
          const script = { bundle: file };
          parsed.set(params.scriptId, script);
          pending.add(script);
        }
      }
      if (method === "Debugger.paused") {
        const id = params.callFrames[0].location.scriptId;
        // The coverage build pauses at the entry after evaluating imports.
        // Taking precise coverage resets counters, including import-only calls.
        client
          .sendCommand("Profiler.takePreciseCoverage")
          .then(() => reset.add(id))
          .finally(() => client.sendCommand("Debugger.resume"))
          .catch((error) => failed(contents, error));
      }
    });
    const start = Promise.all([
      client.sendCommand("Debugger.enable"),
      client.sendCommand("Profiler.enable"),
      client.sendCommand("Profiler.startPreciseCoverage", { callCount: true, detailed: false }),
    ]).catch((error) => failed(contents, error));
    async function take(startup = false) {
      try {
        await start;
        const { result } = await client.sendCommand("Profiler.takePreciseCoverage");
        for (const { scriptId, functions } of result) {
          const script = parsed.get(scriptId);
          if (!script || !reset.has(scriptId)) continue;
          const ranges = calls(functions);
          if (!ranges.length) continue;
          pending.delete(script);
          record({ file: script.bundle, ranges, startup });
        }
      } catch (error) {
        failed(contents, error);
      }
    }
    collectors.add(take);
    contents.once("destroyed", () => collectors.delete(take));
    contents.on("did-finish-load", () => {
      if (!startupMain && contents.getURL().startsWith("app://bundle/")) sampleMain(true);
      return take(true);
    });
    window.on("hide", () => take());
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
          // Best-effort samples can omit executed functions after collection.
          // A script hit conservatively covers the complete first-party bundle.
          if (file && functions.some((fn) => fn.ranges.some((range) => range.count > 0)))
            record({ bundle: file });
        }
      } catch (error) {
        failed(contents, error);
      } finally {
        if (!contents.isDestroyed() && client.isAttached()) client.detach();
      }
    });
  });
}

module.exports = { bootstrap, install, expectLaunch, recorder, calls };
