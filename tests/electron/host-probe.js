// Runs with the system Node executable inside a real PTY on every platform.
const mode = process.argv[2];
process.stdin.setRawMode(true);
if (mode !== "slow-paste") process.stdin.resume();
if (mode === "parser") {
  process.stdout.write("\x1b[10821082\u00a0\r\nPARSER_READY\r\n");
  process.stdin.on("data", (data) => process.stdout.write(data));
} else if (mode === "echo") {
  process.stdout.write("READY\r\n");
  process.stdin.on("data", (data) => process.stdout.write(data));
} else if (mode === "slow-paste") {
  // Limit the actual PTY reads, avoiding stdin stream read-ahead. Leave
  // the first write partially drained across a full input credit window.
  const { read, writeFileSync } = require("node:fs");
  const bytes = Buffer.alloc(Number(process.argv[3]));
  let received = 0;
  function next() {
    const end = received < 8192 ? 8192 : bytes.length;
    read(0, bytes, received, end - received, null, (error, count) => {
      if (error?.code === "EAGAIN") return setTimeout(next, 5);
      if (error) throw error;
      if (!count) process.exit(1);
      received += count;
      if (received === 8192) return setTimeout(next, 1100);
      if (received < bytes.length) return next();
      writeFileSync(process.argv[4], bytes);
    });
  }
  process.stdout.write("SLOW_READER_READY\r\n");
  next();
} else if (mode === "paste") {
  const length = Number(process.argv[3]);
  const chunks = [];
  let received = 0;
  process.stdin.on("data", (chunk) => {
    chunks.push(chunk);
    received += chunk.length;
    if (received < length) return;
    require("node:fs").writeFileSync(process.argv[4], Buffer.concat(chunks));
    process.exit(received === length ? 0 : 1);
  });
  process.stdout.write("PASTE_READER_READY\r\n");
} else if (mode === "startup") {
  // Fixture CLI startup output, followed by an interactive lifetime.
  void (async () => {
    for (let index = 0; index < 1200; index++) {
      if (!process.stdout.write(`STARTUP_${index}:${"x".repeat(440)}\r\n`))
        await new Promise((resolve) => process.stdout.once("drain", resolve));
    }
    process.stdout.write("STARTUP_READY\r\n");
    process.stdin.on("data", (data) => process.stdout.write(data));
  })();
} else {
  process.stdout.write("READY\r\n");
  process.stdin.once("data", async () => {
    // More than 3 MB, retained within the host's 10,000-line scrollback.
    // Every row has an index so dropped output cannot hide behind a final marker.
    for (let index = 0; index < 8000; index++) {
      const line = `ROW_${String(index).padStart(5, "0")}:${"x".repeat(440)}\r\n`;
      if (!process.stdout.write(line)) {
        await new Promise((resolve) => process.stdout.once("drain", resolve));
      }
    }
    process.stdout.write("FLOOD_END\r\n", () => process.exit(0));
  });
}
