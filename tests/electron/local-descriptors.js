const { execFileSync } = require("node:child_process");
const { statSync } = require("node:fs");

function captureDescriptors(pid) {
  // G contains file flags and Darwin's per-descriptor status, in hex.
  // d identifies a pipe or socket even if its NAME is absent or changes.
  return execFileSync("/usr/sbin/lsof", ["-nP", "-p", String(pid), "-FftGdrn"], {
    encoding: "utf8",
  });
}

function parseDescriptors(output) {
  const records = [];
  for (const row of output.split(/^(?=[fp])/mu)) {
    const [fd, ...fields] = row.split("\n");
    if (!/^f[0-9]+$/u.test(fd)) continue;
    const field = (key) => fields.find((line) => line.startsWith(key))?.slice(1);
    const status = /^0x[0-9a-f]+;(0x[0-9a-f]+)$/iu.exec(field("G") ?? "")?.[1];
    records.push({
      fd: Number(fd.slice(1)),
      type: field("t"),
      name: field("n"),
      device: field("d"),
      rawDevice: field("r"),
      // XNU proc_fileinfo.fi_status bit 0 is PROC_FP_SHARED.
      shared: status === undefined ? undefined : (Number(status) & 1) !== 0,
    });
  }
  return records;
}

function descriptorKeys(records) {
  const keys = [];
  for (const { type, name, shared, device, rawDevice } of records) {
    // A directory path alone cannot distinguish independent opens of /.
    // Keep unknown flags conservative. Kernel queue names are only counts.
    if (type === "KQUEUE" || (type === "DIR" && shared === false)) continue;
    if (type === "CHR" && Number(rawDevice) === statSync("/dev/null").rdev) continue;
    if (device && !/^0x0+$/iu.test(device)) keys.push(type + ":" + device);
    else if (name) keys.push(name);
  }
  return keys;
}

module.exports = { captureDescriptors, parseDescriptors, descriptorKeys };
