// shared by appLog.js and agent.js (which builds standalone, see
// docs/Why.md#why-does-agentjs-duplicate-applogjss-log-format-instead-of-importing-it)
// no top-level side effects on purpose, so agent.js can require it safely
const fs = require("node:fs");

// parse one ndjson log line: json with a t/msg pair, else a raw row
// a line that fails to parse (old plain-text content, a hand edit)
// renders as a raw row instead of breaking the page
function parseLogLine(line) {
  try {
    const parsed = JSON.parse(line);
    if (parsed && typeof parsed.t === "string" && typeof parsed.msg === "string") return parsed;
  } catch {
    // fall through to the raw case below
  }
  return { t: null, level: "raw", msg: line };
}

// read back only the last maxBytes of filePath, parsed; used by a
// poller that just needs to scan for a marker, not the whole file
// see docs/Why.md#why-does-checkrollback-read-a-byte-tail-instead-of-readrecententries
function readTailEntries(filePath, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString("utf8").split("\n").filter(Boolean);
    // a read starting mid-file may begin inside a line; drop it
    return (start > 0 ? lines.slice(1) : lines).map(parseLogLine);
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { parseLogLine, readTailEntries };
