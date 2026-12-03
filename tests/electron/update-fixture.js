const { EventEmitter } = require("node:events");
const { appendFileSync } = require("node:fs");
const { join } = require("node:path");
const { app } = require("electron");

function install(entry, { version, installLog }) {
  const module = require(join(entry, "build/main/updates.js"));
  const updater = Object.assign(new EventEmitter(), {
    setFeedURL() {},
    checkForUpdates() {
      globalThis.fakeUpdateChecks++;
    },
    quitAndInstall() {
      appendFileSync(installLog, "quitAndInstall\n");
      app.quit();
    },
  });
  globalThis.fakeUpdateChecks = 0;
  globalThis.finishFakeUpdate = () => updater.emit("update-downloaded");
  const Updates = module.Updates;
  module.Updates = class extends Updates {
    constructor(deps) {
      super({
        ...deps,
        packaged: true,
        platform: "darwin",
        arch: "arm64",
        version,
        updater,
        activityFlags: async () => "",
        getRelease: async () => ({
          url: "https://github.com/scott-r-lindsey/foom/releases/download/v0.2.0/Foom-darwin-arm64-0.2.0.zip",
        }),
        prepareUpdate: async () => ({ url: "file:///fixture/feed.json", dispose: async () => {} }),
      });
    }
  };
}

module.exports = { install };
