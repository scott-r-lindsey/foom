// Runs as the foreground PTY job, independently of the observing test process.
const { readLoginShell, complete } = require(process.argv[4] || process.argv[2]);
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const root = process.env.HOME;
const readers = 24;

// Keep progress independent of PTY delivery. Only the failing test prints it.
function trace(stage) {
  appendFileSync(join(root, "progress"), `${stage}\n`);
}

async function concurrentReads(stage, read) {
  trace(stage);
  let released = false;
  const release = setInterval(() => {
    let ready;
    try {
      ready = readFileSync(join(root, stage), "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    if (ready.split("\n").length - 1 === readers) {
      clearInterval(release);
      // Each reader has already opened the FIFO and consumes exactly one newline.
      writeFileSync(join(root, "release"), "\n".repeat(readers), { flag: "r+" });
      released = true;
      trace(`${stage} released`);
    }
  }, 10);
  try {
    const results = await Promise.all(Array.from({ length: readers }, () => read()));
    if (!released) {
      // Probe preparation can succeed even when version reads fail. Close its listeners.
      await Promise.all(results.map((result) => result.dispose?.()));
      throw new Error(`${stage} finished without releasing ${readers} readers`);
    }
    return results;
  } finally {
    clearInterval(release);
  }
}

console.log(`READY:${process.pid}`);
concurrentReads("login", () =>
  readLoginShell(process.argv[3], ["-ilc", "printf 'fixture-value'"], {
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 256 * 1024,
    cwd: root,
  }),
)
  .then(async (results) => {
    if (results.some(({ stdout }) => stdout !== "fixture-value")) process.exitCode = 1;
    await complete?.(concurrentReads, trace);
    console.log("COMPLETE");
    trace("complete");
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
