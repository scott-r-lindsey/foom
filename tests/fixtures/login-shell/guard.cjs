const { existsSync } = require("node:fs");
const process = require("node:process");
const { setInterval, setTimeout } = require("node:timers");

// The temp runner removes the private directory even after a hard worker exit.
const directory = process.cwd();
const parent = process.ppid;
let stopFile;
let timeoutExitCode = 1;
function stopIfRequested() {
  if (!existsSync(directory) || (stopFile && existsSync(stopFile))) process.exit(0);
  // On Windows a live child can prevent removal of its working directory.
  if (process.platform === "win32") {
    try {
      process.kill(parent, 0);
    } catch (error) {
      if (error.code === "ESRCH") process.exit(0);
    }
  }
}

stopIfRequested();
setInterval(stopIfRequested, 50).unref();
const fallback = setTimeout(() => process.exit(timeoutExitCode), 30_000).unref();

exports.holdFixture = (marker) => {
  stopFile = marker;
  timeoutExitCode = 0;
  stopIfRequested();
  fallback.ref();
};
