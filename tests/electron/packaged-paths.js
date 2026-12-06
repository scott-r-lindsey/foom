const path = require("node:path");

// ASAR index lookups split directory names on the host's path separator.
function buildArchiveEntry(file, paths = path) {
  return paths.join("build", file);
}

module.exports = { buildArchiveEntry };
