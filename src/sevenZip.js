// runs 7-Zip to read and unpack a mod archive, runs inside the windows
// mission agent, every call passes its arguments as a list and never
// through a shell
// see docs/Why.md#why-does-the-agent-run-7-zip-as-a-program-and-check-the-list-first

const { execFile } = require("node:child_process");
const fsSync = require("node:fs");
const path = require("node:path");

// section: constants

// archive types the agent accepts, taken from the file name
const ARCHIVE_EXTENSIONS = [".zip", ".7z", ".rar"];
// how long a list or an unpack may run before it is stopped
const LIST_TIMEOUT_MS = 2 * 60 * 1000;
const EXTRACT_TIMEOUT_MS = 60 * 60 * 1000;
// the listing of a mod with very many files can be long
const LIST_MAX_BUFFER = 128 * 1024 * 1024;

// section: finding the program

// where 7-Zip is: the setting, then next to the agent program, then the path
// SEVEN_ZIP_PATH is read at call time so tests and the installer can set it
function resolveSevenZip() {
  if (process.env.SEVEN_ZIP_PATH) return process.env.SEVEN_ZIP_PATH;
  const beside = path.join(path.dirname(process.execPath), "7z.exe");
  if (process.platform === "win32" && fsSync.existsSync(beside)) return beside;
  return process.platform === "win32" ? "7z.exe" : "7z";
}

// section: reading a listing

// true for a file name with an archive extension the agent accepts
function hasArchiveExtension(fileName) {
  const lower = String(fileName).toLowerCase();
  return ARCHIVE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

// turns the technical listing (7z l -slt -ba) into a list of entries
function parseListing(text) {
  const entries = [];
  for (const block of String(text).split(/\r?\n\r?\n/)) {
    const fields = {};
    for (const line of block.split(/\r?\n/)) {
      const at = line.indexOf(" = ");
      if (at > 0) fields[line.slice(0, at)] = line.slice(at + 3);
    }
    if (fields.Path === undefined) continue;
    const attributes = fields.Attributes || "";
    entries.push({
      path: fields.Path.replace(/\\/g, "/"),
      // the 7z format has no Folder field, its attributes start with D for a folder
      isDir: fields.Folder === "+" || /^D/.test(attributes.trim()),
      size: Number(fields.Size) || 0,
      encrypted: fields.Encrypted === "+",
      // a unix mode string starting with l, or a link field newer 7-Zip versions print
      isLink: /(^|\s)l[rwx-]{9}/.test(attributes) || fields["Symbolic Link"] !== undefined || fields["Hard Link"] !== undefined,
    });
  }
  return entries;
}

// checks a listing before anything is unpacked, returns an error text or null
// an entry that would land outside the folder, a link, or an encrypted file is refused
function checkEntries(entries) {
  // case: nothing in it
  if (entries.length === 0) return "The archive is empty.";
  for (const entry of entries) {
    const parts = entry.path.split("/");
    if (entry.path.startsWith("/") || /^[A-Za-z]:/.test(entry.path) || parts.includes("..")) {
      return `The archive holds a path that leaves its folder: ${entry.path}`;
    }
    if (entry.isLink) return `The archive holds a link: ${entry.path}`;
    if (entry.encrypted) return "The archive is encrypted, which is not supported.";
  }
  return null;
}

// section: running 7-Zip

// runs one 7-Zip command, answers { code, stdout, stderr }, never throws
function run(args, { timeoutMs, maxBuffer = 4 * 1024 * 1024 }) {
  return new Promise((resolve) => {
    const child = execFile(resolveSevenZip(), args, { windowsHide: true, timeout: timeoutMs, maxBuffer, encoding: "utf8" }, (err, stdout, stderr) => {
      // case: the program is missing
      if (err && err.code === "ENOENT") return resolve({ code: -1, missing: true, stdout: "", stderr: "" });
      resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout: stdout || "", stderr: stderr || "", killed: Boolean(err && err.killed) });
    });
    // a password prompt must fail, not wait
    if (child.stdin) child.stdin.end();
  });
}

// reads the entries of an archive, answers { ok, entries, totalSize, fileCount } or { ok: false, error }
async function listArchive(archivePath) {
  const result = await run(["l", "-slt", "-ba", "-sccUTF-8", "--", archivePath], { timeoutMs: LIST_TIMEOUT_MS, maxBuffer: LIST_MAX_BUFFER });
  if (result.missing) return { ok: false, error: "7-Zip is not installed next to the agent. Run the installer again." };
  if (result.killed) return { ok: false, error: "Reading the archive took too long." };
  if (result.code !== 0) return { ok: false, error: "The archive could not be read. It may be broken, encrypted, or not a zip, 7z or rar file." };
  const entries = parseListing(result.stdout);
  const problem = checkEntries(entries);
  if (problem) return { ok: false, error: problem };
  const files = entries.filter((e) => !e.isDir);
  return { ok: true, entries, totalSize: files.reduce((sum, e) => sum + e.size, 0), fileCount: files.length };
}

// unpacks an archive into an existing empty folder, answers { ok } or { ok: false, error }
async function extractArchive(archivePath, destDir) {
  // -y answers yes to prompts, -bso0 and -bsp0 silence the output
  const result = await run(["x", "-y", "-bso0", "-bsp0", `-o${destDir}`, "--", archivePath], { timeoutMs: EXTRACT_TIMEOUT_MS });
  if (result.missing) return { ok: false, error: "7-Zip is not installed next to the agent. Run the installer again." };
  if (result.killed) return { ok: false, error: "Unpacking took too long." };
  if (result.code !== 0) return { ok: false, error: "The archive could not be unpacked. It may be broken or too big for the disk." };
  return { ok: true };
}

module.exports = {
  ARCHIVE_EXTENSIONS,
  hasArchiveExtension,
  resolveSevenZip,
  parseListing,
  checkEntries,
  listArchive,
  extractArchive,
};
