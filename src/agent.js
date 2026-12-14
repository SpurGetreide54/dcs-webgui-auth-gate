// runs on the physical windows host next to the dcs gameservers, the
// only place that can reach a dcs server's control port (127.0.0.1-only)
// see docs/Deployment-Topology.md

// express and the upload/proxy/archive libraries this agent needs
const http = require("node:http");
const express = require("express");
const multer = require("multer");
const path = require("node:path");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const crypto = require("node:crypto");
const { pipeline } = require("node:stream/promises");
const util = require("node:util");
const { createProxyMiddleware } = require("http-proxy-middleware");
const tar = require("tar");
const { ZipArchive } = require("archiver");
const { isVersionGreater } = require("./versionCompare");
const { INSTANCE_NAME_RE, isReservedInstanceName, asyncHandler, errorHandler, logFatalAndExit } = require("./common");
const { createModEngine } = require("./modEngine");
const { createInstallManager } = require("./modInstall");
const { createLinkJob } = require("./modLinkJob");
const { hasArchiveExtension } = require("./sevenZip");
const { otherSlot } = require("./activeSlot");
const { readTailEntries } = require("./logTail");
const restart = require("./restart");
const instanceStatus = require("./instanceStatus");
const { listenWithRetry } = require("./listenRetry");

// __AGENT_VERSION__ is baked in at build time by build-agent-exe.sh's
// esbuild --define; unbundled (tests, local dev under node) falls
// through to reading package.json live
const AGENT_VERSION = typeof __AGENT_VERSION__ !== "undefined" ? __AGENT_VERSION__ : require("../package.json").version;

// wrap console.* into the same ndjson line shape as src/appLog.js
// see docs/Why.md#why-does-agentjs-duplicate-applogjss-log-format-instead-of-importing-it
function installConsoleCapture() {
  const original = { log: console.log, warn: console.warn, error: console.error, debug: console.debug };
  // write one captured console call as an ndjson line
  function emit(write, level, args) {
    const msg = args.map((a) => (typeof a === "string" ? a : util.inspect(a))).join(" ");
    write(JSON.stringify({ t: new Date().toISOString(), level, msg }));
  }
  console.log = (...args) => emit(original.log, "log", args);
  console.warn = (...args) => emit(original.warn, "warn", args);
  console.error = (...args) => emit(original.error, "error", args);
  // its own level, kept in sync with appLog.js's console.debug wrapper
  console.debug = (...args) => emit(original.debug, "debug", args);
}
installConsoleCapture();

const PORT = Number(process.env.AGENT_PORT || 4000);
const MAX_MISSION_BYTES = Number(process.env.MAX_MISSION_BYTES || 200 * 1024 * 1024);
const SAVED_GAMES_ROOT = process.env.DCS_SAVED_GAMES_ROOT;

// process.execPath, through the "current" junction, resolves to
// whichever slot is actually running, install.ps1 pins this to
// installdir\agent.log explicitly, the same path nssm already writes to
const AGENT_LOG_FILE = process.env.AGENT_LOG_FILE || path.join(path.dirname(process.execPath), "agent.log");
const MAX_LOG_READ_LINES = 1000;
// comfortably above 1000 lines * well-under-300-bytes-each in this format
const AGENT_LOG_TAIL_BYTES = 512 * 1024;

// resolve this agent's own bearer token, generating and persisting
// one on first start if none was given
// see docs/Why.md#why-does-the-agent-persist-its-own-generated-token-instead-of-requiring-one-upfront
function resolveAgentToken() {
  if (process.env.MISSION_AGENT_TOKEN) return process.env.MISSION_AGENT_TOKEN;

  const tokenFile = process.env.MISSION_AGENT_TOKEN_FILE || path.join(path.dirname(process.execPath), "agent-token.txt");
  try {
    const existing = fsSync.readFileSync(tokenFile, "utf8").trim();
    if (existing) {
      console.log(`Loaded the existing MISSION_AGENT_TOKEN from ${tokenFile}.`);
      return existing;
    }
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }

  const token = crypto.randomBytes(32).toString("hex");
  try {
    fsSync.writeFileSync(tokenFile, token, "utf8");
    console.log(`Generated a new MISSION_AGENT_TOKEN, saved to ${tokenFile}.`);
  } catch (err) {
    console.warn(
      `Generated a new MISSION_AGENT_TOKEN but could not save it to ${tokenFile}: ${err.message}. ` +
        `This token is in-memory only and will change on the next restart.`
    );
  }
  return token;
}

const AGENT_TOKEN = resolveAgentToken();

// nothing else here works without knowing where missions actually live
if (!SAVED_GAMES_ROOT) {
  console.error("DCS_SAVED_GAMES_ROOT is not set. Refusing to start.");
  process.exit(1);
}

// turn an instance name into its real directory, or null if unsafe
function resolveInstanceDir(instanceName) {
  // a non-string would coerce through the regex test below, then
  // throw inside path.join
  // see docs/Why.md#why-does-the-agent-check-typeof-before-every-path-operation
  if (typeof instanceName !== "string") return null;
  if (!INSTANCE_NAME_RE.test(instanceName)) return null;
  // the mod library lives under that name, it is no server
  if (isReservedInstanceName(instanceName)) return null;
  const dir = path.join(SAVED_GAMES_ROOT, instanceName);
  const resolvedRoot = path.resolve(SAVED_GAMES_ROOT);
  const resolvedDir = path.resolve(dir);
  if (resolvedDir !== resolvedRoot && !resolvedDir.startsWith(resolvedRoot + path.sep)) return null;
  return resolvedDir;
}

// the path autoexec.cfg lives at for a given instance directory
function autoexecPath(instanceDir) {
  return path.join(instanceDir, "Config", "autoexec.cfg");
}

// read today's webgui_port from autoexec.cfg, never guessing or writing
async function readWebguiPort(instanceDir) {
  let contents;
  try {
    contents = await fs.readFile(autoexecPath(instanceDir), "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return { configExists: false, webguiPort: null };
    throw err;
  }
  // anchored per line, ignores a trailing lua comment, last match wins
  // see docs/Why.md#why-does-readwebguiport-anchor-its-regex-per-line
  const matches = [...contents.matchAll(/^\s*webgui_port\s*=\s*(\d+)\s*(?:--.*)?$/gim)];
  const last = matches.pop();
  return { configExists: true, webguiPort: last ? Number(last[1]) : null };
}

const app = express();
// drop the x-powered-by header, no need to advertise the framework
app.disable("x-powered-by");

// express middleware: require a valid bearer token on every request
function checkToken(req, res, next) {
  const header = req.get("authorization") || "";
  const [scheme, token] = header.split(" ");
  if (scheme !== "Bearer" || !token) return res.status(401).send("Missing bearer token.");
  const expected = Buffer.from(AGENT_TOKEN);
  const got = Buffer.from(token);
  // constant time, a naive === leaks the token one byte at a time
  // through timing differences to anyone who can reach this port
  const match = expected.length === got.length && crypto.timingSafeEqual(expected, got);
  if (!match) return res.status(401).send("Invalid bearer token.");
  next();
}

// express middleware: resolve :instanceName into req.instanceDir
function requireInstanceDir(req, res, next) {
  const dir = resolveInstanceDir(req.params.instanceName);
  if (!dir) return res.status(400).send("Invalid instance name.");
  req.instanceDir = dir;
  next();
}

// section: connectivity check, for the auth-gate's diagnostics page

app.get("/ping", checkToken, (req, res) => {
  res.json({ ok: true });
});

// section: mission upload, list, download, soft-delete

// the Missions folder under one instance's own directory
function missionsDir(instanceDir) {
  return path.join(instanceDir, "Missions");
}

// turn admin-typed-adjacent input into a safe path inside targetDir
// shared by upload, download, and trash below
function safeMissionPath(targetDir, filename, { requireMiz = false } = {}) {
  // a non-string entry would otherwise throw inside path.basename below
  // see docs/Why.md#why-does-the-agent-check-typeof-before-every-path-operation
  if (typeof filename !== "string") return null;
  // strips any directory components first
  const safeName = path.basename(filename);
  // an empty or dot-led name resolves to targetDir itself (or a
  // hidden entry such as .trash), never a real mission
  // see docs/Why.md#why-does-safemissionpath-reject-empty-and-dot-led-names
  if (!safeName || safeName.startsWith(".")) return null;
  // callers resolving a trash entry's own on-disk name (ending in
  // .<timestamp>, not .miz) leave this off, see
  // docs/Why.md#why-do-download-trash-and-restore-require-miz-like-upload-already-did
  if (requireMiz && !safeName.toLowerCase().endsWith(".miz")) return null;
  const finalPath = path.join(targetDir, safeName);
  const resolvedTarget = path.resolve(targetDir);
  const resolvedFinal = path.resolve(finalPath);
  if (!resolvedFinal.startsWith(resolvedTarget + path.sep)) return null;
  return { safeName, finalPath };
}

// true only for an existing plain file, never a directory
async function isExistingFile(filePath) {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

// claims the first unused "<name>(n).ext" for a colliding upload by
// hard-linking the tmp file into place, so two uploads racing for the
// same name can never overwrite each other, see docs/Why.md#why-does-the-upload-claim-its-final-name-with-fslink-instead-of-checking-then-renaming
async function claimMissionName(targetDir, tmpPath, safeName) {
  const ext = path.extname(safeName);
  const base = safeName.slice(0, -ext.length);
  let candidate = safeName;
  for (let n = 1; ; n++) {
    const finalPath = path.join(targetDir, candidate);
    try {
      await fs.link(tmpPath, finalPath);
      return { safeName: candidate, finalPath };
    } catch (err) {
      // branch: someone else just claimed this exact name, try the next one
      if (err.code !== "EEXIST") throw err;
      candidate = `${base}(${n})${ext}`;
    }
  }
}

// an RFC 6266 Content-Disposition value: a quoted ascii fallback for
// clients that don't decode filename*, plus the real name for ones that do
// see docs/Why.md#why-does-content-disposition-carry-two-filenames
function contentDispositionValue(filename) {
  const asciiFallback = filename.replace(/[^\x20-\x7e]/g, "_").replace(/[\\"]/g, "\\$&");
  // encodeURIComponent leaves ' ( ) * as-is; RFC 5987's attr-char excludes them
  const rfc5987Name = encodeURIComponent(filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${rfc5987Name}`;
}

// missions arrive in memory, then get written to disk atomically
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_MISSION_BYTES, files: 1 },
  // multer's own default reads multipart filenames as latin1, which
  // mangles anything non-ASCII, see
  // docs/Why.md#why-does-multer-need-defparamcharset-utf8
  defParamCharset: "utf8",
});

app.post("/upload", checkToken, upload.single("mission"), asyncHandler(async (req, res) => {
  const instanceName = req.body?.instance_name;
  const instanceDir = resolveInstanceDir(instanceName);
  if (!instanceDir) return res.status(400).send("Unknown or invalid instance_name.");
  if (!req.file) return res.status(400).send("No file provided.");
  if (!req.file.originalname.toLowerCase().endsWith(".miz")) {
    return res.status(400).send("Only .miz files are accepted.");
  }

  const targetDir = missionsDir(instanceDir);
  const resolved = safeMissionPath(targetDir, req.file.originalname);
  if (!resolved) return res.status(400).send("Invalid filename.");

  await fs.mkdir(targetDir, { recursive: true });

  const tmpPath = path.join(targetDir, `.${crypto.randomBytes(6).toString("hex")}.tmp`);
  let claimed;
  try {
    await fs.writeFile(tmpPath, req.file.buffer);
    // a same-name collision is saved alongside the existing mission
    // under a (1), (2), ... suffix, never overwriting it, even against
    // a second upload racing for the same name
    claimed = await claimMissionName(targetDir, tmpPath, resolved.safeName);
  } catch (err) {
    await fs.rm(tmpPath, { force: true });
    return res.status(500).send(`Write failed: ${err.message}`);
  }
  await fs.rm(tmpPath, { force: true });

  res.json({ ok: true, path: claimed.finalPath, safeName: claimed.safeName });
}));

app.get("/missions/:instanceName", checkToken, requireInstanceDir, asyncHandler(async (req, res) => {
  const targetDir = missionsDir(req.instanceDir);
  let entries;
  try {
    entries = await fs.readdir(targetDir, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return res.json({ missions: [] });
    return res.status(500).send(`Could not list missions: ${err.message}`);
  }

  const missions = await Promise.all(
    entries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".miz"))
      .map(async (entry) => {
        const stat = await fs.stat(path.join(targetDir, entry.name));
        return { name: entry.name, size: stat.size, modifiedAt: stat.mtime.toISOString() };
      })
  );
  res.json({ missions });
}));

app.post("/missions/:instanceName/download", checkToken, requireInstanceDir, express.json(), asyncHandler(async (req, res) => {
  // same dedupe as the trash route below, so a repeated name can't
  // make archive.file() write the same zip entry twice
  const names = [...new Set(Array.isArray(req.body?.missions) ? req.body.missions : [])];
  if (names.length === 0) return res.status(400).send("No missions named.");

  const targetDir = missionsDir(req.instanceDir);
  const resolvedPaths = [];
  for (const name of names) {
    const resolved = safeMissionPath(targetDir, name, { requireMiz: true });
    if (!resolved) return res.status(400).send(`Invalid mission name: ${name}`);
    if (!(await isExistingFile(resolved.finalPath))) return res.status(404).send(`Mission not found: ${resolved.safeName}`);
    resolvedPaths.push(resolved);
  }

  // one .miz is already a zip, renamed, so it needs no wrapping at all
  if (resolvedPaths.length === 1) {
    const { safeName, finalPath } = resolvedPaths[0];
    // open before setting any header: a file removed or replaced
    // after the isExistingFile check gets a real 500, not a reset
    // see docs/Why.md#why-does-the-download-handler-remove-its-own-content-type-header-on-failure
    let fd;
    try {
      fd = fsSync.openSync(finalPath, "r");
    } catch (err) {
      return res.status(500).send(`Failed to read mission: ${err.message}`);
    }
    res.set("Content-Disposition", contentDispositionValue(safeName));
    res.set("Content-Type", "application/zip");
    const stream = fsSync.createReadStream(finalPath, { fd });
    // the open above already ruled out the likely failure; anything
    // past this point can only reset the connection, not reply
    return pipeline(stream, res).catch((err) => res.destroy(err));
  }

  // more than one gets bundled, unmodified, into one outer zip
  res.set("Content-Disposition", contentDispositionValue("missions.zip"));
  res.set("Content-Type", "application/zip");
  // already-compressed .miz files, re-compressing just burns cpu
  const archive = new ZipArchive({ zlib: { level: 0 } });
  // starts before finalize(), since archiver buffers internally until
  // finalize() signals end; archiver reads each file lazily from
  // there, after headers are already streamed, so a failure can only reset
  const done = pipeline(archive, res).catch((err) => res.destroy(err));
  for (const { safeName, finalPath } of resolvedPaths) {
    archive.file(finalPath, { name: safeName });
  }
  archive.finalize();
  await done;
}));

app.post("/missions/:instanceName/trash", checkToken, requireInstanceDir, express.json(), asyncHandler(async (req, res) => {
  // a repeated name is a no-op, not a second, failing rename
  const names = [...new Set(Array.isArray(req.body?.missions) ? req.body.missions : [])];
  if (names.length === 0) return res.status(400).send("No missions named.");

  const targetDir = missionsDir(req.instanceDir);
  const resolvedPaths = [];
  for (const name of names) {
    const resolved = safeMissionPath(targetDir, name, { requireMiz: true });
    if (!resolved) return res.status(400).send(`Invalid mission name: ${name}`);
    if (!(await isExistingFile(resolved.finalPath))) return res.status(404).send(`Mission not found: ${resolved.safeName}`);
    resolvedPaths.push(resolved);
  }

  // move aside, never unlink, see docs/Why.md#why-does-the-mission-agent-have-no-accounts-just-a-shared-bearer-token
  const trashDir = path.join(targetDir, ".trash");
  await fs.mkdir(trashDir, { recursive: true });
  try {
    for (const { safeName, finalPath } of resolvedPaths) {
      // bump the millisecond suffix on a same-millisecond collision,
      // rather than let fs.rename silently replace the earlier entry
      let ts = Date.now();
      let target = path.join(trashDir, `${safeName}.${ts}`);
      while (await isExistingFile(target)) {
        ts++;
        target = path.join(trashDir, `${safeName}.${ts}`);
      }
      await fs.rename(finalPath, target);
    }
  } catch (err) {
    return res.status(500).send(`Could not move to trash: ${err.message}`);
  }
  res.json({ ok: true });
}));

// a trashed file's on-disk name is "<original name>.<Date.now()>", see
// the trash route above, this splits it back into both parts
function parseTrashEntryName(entryName) {
  const match = entryName.match(/^(.+)\.(\d+)$/);
  if (!match) return null;
  const trashedAt = new Date(Number(match[2]));
  // a digit run beyond the Date range (a hand-placed entry), treated
  // the same as a name that doesn't match the regex at all
  if (Number.isNaN(trashedAt.getTime())) return null;
  return { name: match[1], trashedAt: trashedAt.toISOString() };
}

app.get("/missions/:instanceName/trash", checkToken, requireInstanceDir, asyncHandler(async (req, res) => {
  const trashDir = path.join(missionsDir(req.instanceDir), ".trash");
  let entries;
  try {
    entries = await fs.readdir(trashDir, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return res.json({ trash: [] });
    return res.status(500).send(`Could not list trash: ${err.message}`);
  }

  const trash = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const parsed = parseTrashEntryName(entry.name);
        // an entry that doesn't parse predates this format or was
        // placed there by hand, list only what this feature itself trashed
        if (!parsed) return null;
        const stat = await fs.stat(path.join(trashDir, entry.name));
        return { trashName: entry.name, name: parsed.name, size: stat.size, trashedAt: parsed.trashedAt };
      })
  );
  res.json({ trash: trash.filter(Boolean) });
}));

app.post(
  "/missions/:instanceName/trash/restore",
  checkToken,
  requireInstanceDir,
  express.json(),
  asyncHandler(async (req, res) => {
    const trashNames = Array.isArray(req.body?.trash) ? req.body.trash : [];
    if (trashNames.length === 0) return res.status(400).send("No trash entries named.");

    const targetDir = missionsDir(req.instanceDir);
    const trashDir = path.join(targetDir, ".trash");
    // same reasoning as safeMissionPath itself: reject every bad name
    // before moving any file, so a bad name can't leave a half-applied batch
    const seenDestinations = new Set();
    const toRestore = [];
    for (const trashName of trashNames) {
      const resolved = safeMissionPath(trashDir, trashName);
      if (!resolved) return res.status(400).send(`Invalid trash entry: ${trashName}`);
      if (!(await isExistingFile(resolved.finalPath))) return res.status(404).send(`Trash entry not found: ${resolved.safeName}`);
      const parsed = parseTrashEntryName(resolved.safeName);
      if (!parsed) return res.status(400).send(`Unrecognized trash entry: ${resolved.safeName}`);
      // a trash entry whose original name wasn't .miz is exactly as
      // unsupported, from the restorer's point of view, as one that
      // doesn't parse at all
      if (!parsed.name.toLowerCase().endsWith(".miz")) return res.status(400).send(`Unrecognized trash entry: ${resolved.safeName}`);
      // on disk already, or claimed earlier in this same batch, either
      // way a silent fs.rename below would overwrite it
      const destination = path.join(targetDir, parsed.name);
      if (seenDestinations.has(destination) || (await isExistingFile(destination))) {
        return res.status(409).send(`A mission named "${parsed.name}" already exists, remove it first.`);
      }
      seenDestinations.add(destination);
      toRestore.push({ from: resolved.finalPath, to: destination, name: parsed.name });
    }

    try {
      for (const { from, to } of toRestore) {
        await fs.rename(from, to);
      }
    } catch (err) {
      return res.status(500).send(`Could not restore from trash: ${err.message}`);
    }
    res.json({ ok: true, restored: toRestore.map((r) => r.name) });
  })
);

// section: webgui control port, status, config write, relay

// kept entirely outside the /webgui/:instanceName/* namespace below,
// since that prefix's own pathRewrite forwards arbitrary
// client-supplied sub-paths into the proxy, see docs/Why.md#why-do-the-agents-own-status-and-ensure-port-routes-live-under-admin
app.get("/admin/webgui/:instanceName/status", checkToken, requireInstanceDir, asyncHandler(async (req, res) => {
  const status = await readWebguiPort(req.instanceDir);
  res.json(status);
}));

app.post("/admin/webgui/:instanceName/ensure-port", checkToken, requireInstanceDir, express.json(), asyncHandler(async (req, res) => {
  const port = Number(req.body?.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return res.status(400).json({ error: "port must be an integer in 1..65535" });
  }

  const current = await readWebguiPort(req.instanceDir);
  if (current.webguiPort !== null) {
    // defensive no-op, never silently overwrite a value already there
    return res.json({ ok: true, webguiPort: current.webguiPort, created: false });
  }

  const cfgPath = autoexecPath(req.instanceDir);
  const line = `webgui_port = ${port}`;
  if (current.configExists) {
    // append, never rewrite, other key=value pairs must survive
    await fs.appendFile(cfgPath, `\n${line}\n`, "utf8");
  } else {
    await fs.mkdir(path.dirname(cfgPath), { recursive: true });
    await fs.writeFile(cfgPath, `${line}\n`, "utf8");
  }
  res.json({ ok: true, webguiPort: port, created: true });
}));

// section: the state and players of each dcs server

// one manager for the whole agent, tests swap it through app.locals
// the restart manager is read at call time, so a swapped one counts too
app.locals.statusManager = instanceStatus.createStatusManager({
  readPort: async (instanceName) => {
    const dir = resolveInstanceDir(instanceName);
    return dir ? (await readWebguiPort(dir)).webguiPort : null;
  },
  restartStatus: (instanceName) => app.locals.restartManager.status(instanceName),
});

// asks for the status of many servers at once, the gate sends the names it knows
app.post("/admin/status", checkToken, express.json(), asyncHandler(async (req, res) => {
  const names = req.body?.instances;
  // case: not a list of names, or more than one dashboard can hold
  if (!Array.isArray(names) || names.length > instanceStatus.MAX_NAMES || names.some((name) => resolveInstanceDir(name) === null)) {
    return res.status(400).json({ error: `instances must be a list of up to ${instanceStatus.MAX_NAMES} valid instance names.` });
  }
  res.json({ statuses: await req.app.locals.statusManager.statuses(names) });
}));

// section: the mod library and the mods of each server

// one engine for the whole agent, tests swap it through app.locals
app.locals.modEngine = createModEngine({ savedGamesRoot: SAVED_GAMES_ROOT });

// the http status for an engine answer that failed
const MOD_ERROR_STATUS = {
  "bad-id": 400,
  "bad-path": 400,
  "bad-version": 400,
  "empty-version": 400,
  "no-version": 404,
  "not-found": 404,
  "no-instance": 404,
  "not-staged": 404,
  "bad-name": 400,
  "same-mod": 400,
  "empty-version": 400,
  failed: 500,
};

// sends an engine answer, a failure with its code and the matching status
function sendModResult(res, result) {
  if (result.ok) return res.json(result);
  res.status(MOD_ERROR_STATUS[result.code] || 409).json({ error: result.error, code: result.code });
}

// true unless the installer turned mod downloads off, read on each call so a test can flip it
// see docs/Why.md#why-can-the-agent-turn-mod-downloads-off
function modDownloadsOn() {
  return process.env.AGENT_MOD_DOWNLOADS !== "off";
}

app.get("/admin/mods/library", checkToken, asyncHandler(async (req, res) => {
  // the flag tells the gate whether to show its download buttons
  res.json({ ...(await req.app.locals.modEngine.listLibrary()), downloadsEnabled: modDownloadsOn() });
}));

// streams one library version as a zip, paths inside the zip start at the instance folder
app.get("/admin/mods/library/:modId/:version/download", checkToken, asyncHandler(async (req, res) => {
  // case: the installer turned downloads off
  if (!modDownloadsOn()) return res.status(403).json({ error: "Mod downloads are turned off on the mod host.", code: "downloads-off" });
  const { modId, version } = req.params;
  const opened = await req.app.locals.modEngine.openDownload({ modId, version });
  if (!opened.ok) return sendModResult(res, opened);
  const who = cleanRequestedBy(req.query.requestedBy);
  console.log(`mods: download of ${modId} version ${version} started, asked by ${who}`);
  res.set("Content-Disposition", contentDispositionValue(`${modId}-${version}.zip`));
  res.set("Content-Type", "application/zip");
  // mods are mostly packed already, so the zip only stores
  const archive = new ZipArchive({ zlib: { level: 0 } });
  // a failure after the first byte can only reset the connection, so the browser never sees a clean but cut zip
  const done = pipeline(archive, res)
    .then(() => console.log(`mods: download of ${modId} version ${version} finished`))
    .catch((err) => {
      console.warn(`mods: download of ${modId} version ${version} stopped: ${err.message}`);
      res.destroy(err);
    })
    .finally(opened.release);
  for (const file of opened.files) archive.file(file.abs, { name: file.name });
  archive.finalize();
  await done;
}));

app.delete("/admin/mods/library/:modId/:version?", checkToken, asyncHandler(async (req, res) => {
  const result = await req.app.locals.modEngine.deleteFromLibrary({ modId: req.params.modId, version: req.params.version });
  if (result.ok) console.log(`mods: deleted ${req.params.modId}${req.params.version ? ` version ${req.params.version}` : ""} from the library`);
  sendModResult(res, result);
}));

// sets the display name of a library mod
app.post("/admin/mods/library/:modId/rename", checkToken, express.json(), asyncHandler(async (req, res) => {
  const result = await req.app.locals.modEngine.renameMod({ modId: req.params.modId, name: req.body?.name });
  if (result.ok) console.log(`mods: ${req.params.modId} is now called ${JSON.stringify(result.name)}, asked by ${cleanRequestedBy(req.body?.requestedBy)}`);
  sendModResult(res, result);
}));

// moves a mod's own folder to another place inside one version
app.post("/admin/mods/library/:modId/:version/folder", checkToken, express.json(), asyncHandler(async (req, res) => {
  const { from, to } = req.body || {};
  const result = await req.app.locals.modEngine.moveFolder({ modId: req.params.modId, version: req.params.version, from, to });
  if (result.ok) console.log(`mods: ${req.params.modId} version ${req.params.version} folder ${from} moved to ${to}, asked by ${cleanRequestedBy(req.body?.requestedBy)}`);
  sendModResult(res, result);
}));

// folds one version of a library mod into a version of another
app.post("/admin/mods/library/:modId/merge", checkToken, express.json(), asyncHandler(async (req, res) => {
  const { version, targetId, targetVersion } = req.body || {};
  const result = await req.app.locals.modEngine.mergeMods({ sourceId: req.params.modId, sourceVersion: version, targetId, targetVersion });
  if (result.ok) console.log(`mods: ${req.params.modId} version ${version} merged into ${targetId} version ${targetVersion}, asked by ${cleanRequestedBy(req.body?.requestedBy)}`);
  sendModResult(res, result);
}));

app.get("/admin/mods/server/:instanceName", checkToken, requireInstanceDir, asyncHandler(async (req, res) => {
  sendModResult(res, await req.app.locals.modEngine.serverState({ instanceName: req.params.instanceName, instanceDir: req.instanceDir }));
}));

app.post("/admin/mods/server/:instanceName/enable", checkToken, requireInstanceDir, express.json(), asyncHandler(async (req, res) => {
  const { modId, version } = req.body || {};
  const result = await req.app.locals.modEngine.enable({ instanceName: req.params.instanceName, instanceDir: req.instanceDir, modId, version });
  if (result.ok) console.log(`mods: ${req.params.instanceName} ${modId} version ${version} on, asked by ${cleanRequestedBy(req.body?.requestedBy)}`);
  sendModResult(res, result);
}));

app.post("/admin/mods/server/:instanceName/disable", checkToken, requireInstanceDir, express.json(), asyncHandler(async (req, res) => {
  const { modId } = req.body || {};
  const result = await req.app.locals.modEngine.disable({ instanceName: req.params.instanceName, instanceDir: req.instanceDir, modId });
  if (result.ok) console.log(`mods: ${req.params.instanceName} ${modId} off, asked by ${cleanRequestedBy(req.body?.requestedBy)}`);
  sendModResult(res, result);
}));

app.post("/admin/mods/server/:instanceName/adopt", checkToken, requireInstanceDir, express.json(), asyncHandler(async (req, res) => {
  const { rel, rels, modId, version } = req.body || {};
  const result = await req.app.locals.modEngine.adopt({ instanceName: req.params.instanceName, instanceDir: req.instanceDir, rel, rels, modId, version });
  const asked = cleanRequestedBy(req.body?.requestedBy);
  const named = [].concat(rels === undefined ? rel : rels).join(", ");
  // case: the server holds a folder, the move waits for a restart
  if (result.ok && result.staged) console.log(`mods: ${req.params.instanceName} ${named} waits for a restart to move into the library as ${result.modId}, asked by ${asked}`);
  // case: the folders moved
  else if (result.ok) console.log(`mods: ${req.params.instanceName} ${named} moved into the library as ${result.modId}, asked by ${asked}`);
  sendModResult(res, result);
}));

// runs the moves that wait for a restart, for a server that was stopped by hand
app.post("/admin/mods/server/:instanceName/pending/apply", checkToken, requireInstanceDir, express.json(), asyncHandler(async (req, res) => {
  const result = await req.app.locals.modEngine.applyPending({ instanceName: req.params.instanceName, instanceDir: req.instanceDir });
  if (result.ok && result.done.length) console.log(`mods: ${req.params.instanceName} moved ${countFolders(result.done)} staged folder(s) into the library, asked by ${cleanRequestedBy(req.body?.requestedBy)}`);
  sendModResult(res, result);
}));

// takes one waiting move off the list
app.post("/admin/mods/server/:instanceName/pending/cancel", checkToken, requireInstanceDir, express.json(), asyncHandler(async (req, res) => {
  const { rel } = req.body || {};
  const result = await req.app.locals.modEngine.cancelPending({ instanceName: req.params.instanceName, instanceDir: req.instanceDir, rel });
  if (result.ok) console.log(`mods: ${req.params.instanceName} ${rel} and its move no longer wait for a restart, asked by ${cleanRequestedBy(req.body?.requestedBy)}`);
  sendModResult(res, result);
}));

// section: installing a mod from archives

// one install manager for the whole agent, tests swap it through app.locals
app.locals.installManager = createInstallManager({ savedGamesRoot: SAVED_GAMES_ROOT });

// the largest archive taken in, and the largest piece of one upload request
const MAX_ARCHIVE_BYTES = Number(process.env.MAX_MOD_ARCHIVE_BYTES || 2 * 1024 * 1024 * 1024);
const MAX_CHUNK_BYTES = 64 * 1024 * 1024;

// the download from a link, next to the install job
app.locals.linkJob = createLinkJob({ installManager: app.locals.installManager, maxBytes: MAX_ARCHIVE_BYTES });

// the http status for an install answer that failed
const INSTALL_ERROR_STATUS = { "no-job": 404, "bad-id": 400, "bad-choice": 400, "bad-plan": 400, empty: 400, "too-many": 409, failed: 500 };

// sends an install answer, a failure with its code and the matching status
function sendInstallResult(res, result) {
  if (result.ok) return res.json(result);
  res.status(INSTALL_ERROR_STATUS[result.code] || 409).json({ error: result.error, code: result.code });
}

app.get("/admin/mods/install", checkToken, (req, res) => {
  res.json(req.app.locals.installManager.status());
});

app.post("/admin/mods/install", checkToken, express.json(), asyncHandler(async (req, res) => {
  const result = await req.app.locals.installManager.start({ requestedBy: cleanRequestedBy(req.body?.requestedBy) });
  sendInstallResult(res, result);
}));

// takes one piece of an upload in order, the piece starts where the file ends
// a piece that starts elsewhere is refused with the size, so the sender can resume
app.put("/admin/mods/install/incoming/:fileName", checkToken, asyncHandler(async (req, res) => {
  const manager = req.app.locals.installManager;
  const fileName = req.params.fileName;
  const offset = Number(req.query.offset);
  const total = Number(req.query.total);
  if (manager.status().state !== "waiting" && manager.status().state !== "review") {
    return res.status(409).json({ error: "There is no install open to take an archive.", code: "no-job" });
  }
  if (!hasArchiveExtension(fileName) || !isSafeFileName(fileName)) return res.status(400).json({ error: "Only zip, 7z and rar archives are accepted.", code: "bad-name" });
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(total) || total <= 0) return res.status(400).json({ error: "offset and total must be whole numbers.", code: "bad-range" });
  if (total > MAX_ARCHIVE_BYTES) return res.status(413).json({ error: `An archive may be at most ${MAX_ARCHIVE_BYTES} bytes.`, code: "too-big" });
  const target = manager.incomingPath(fileName);
  // the first piece checks the disk before anything is written
  if (offset === 0) {
    await fs.rm(target, { force: true });
    const space = await manager.checkSpace(total);
    if (!space.ok) return res.status(507).json({ error: space.error, code: "no-space" });
  }
  const have = await fs.stat(target).then((s) => s.size, () => 0);
  if (have !== offset) return res.status(409).json({ error: "The piece does not start where the file ends.", code: "bad-offset", size: have });

  let received = 0;
  const out = fsSync.createWriteStream(target, { flags: "a" });
  const failed = await new Promise((resolve) => {
    req.on("data", (chunk) => {
      received += chunk.length;
      // case: more than the piece limit or than the announced total, stop and cut back
      if (received > MAX_CHUNK_BYTES || offset + received > total) {
        req.unpipe(out);
        out.end();
        resolve("too-much");
      }
    });
    req.on("error", () => resolve("aborted"));
    req.on("aborted", () => resolve("aborted"));
    out.on("error", () => resolve("write"));
    out.on("finish", () => resolve(null));
    req.pipe(out);
  });
  if (failed) {
    await fs.truncate(target, offset).catch(() => {});
    return res.status(failed === "too-much" ? 413 : 500).json({ error: "The piece could not be taken in.", code: failed });
  }
  res.json({ ok: true, size: offset + received, complete: offset + received === total });
}));

// the plain name of an archive file, no path and no odd characters
function isSafeFileName(name) {
  return typeof name === "string" && name.length <= 150 && !/[\\/:*?"<>|\0]/.test(name) && name !== "." && name !== "..";
}

// starts the work on an archive that lies in the incoming folder
app.post("/admin/mods/install/part", checkToken, express.json(), asyncHandler(async (req, res) => {
  const fileName = req.body?.fileName;
  if (!isSafeFileName(fileName)) return res.status(400).json({ error: "That is not a valid file name.", code: "bad-name" });
  const incoming = req.app.locals.installManager.incomingPath(fileName);
  if (!(await fs.stat(incoming).then((s) => s.isFile(), () => false))) return res.status(404).json({ error: "That archive did not arrive.", code: "no-file" });
  sendInstallResult(res, req.app.locals.installManager.addPart(fileName));
}));

app.post("/admin/mods/install/update", checkToken, express.json(), asyncHandler(async (req, res) => {
  sendInstallResult(res, req.app.locals.installManager.update({ placements: req.body?.placements }));
}));

app.post("/admin/mods/install/remove-part", checkToken, express.json(), asyncHandler(async (req, res) => {
  sendInstallResult(res, await req.app.locals.installManager.removePart(req.body?.n));
}));

app.post("/admin/mods/install/commit", checkToken, express.json(), asyncHandler(async (req, res) => {
  const { modId, name, version, remember } = req.body || {};
  const result = await req.app.locals.installManager.commit({ modId, name, version, remember: remember === true });
  if (result.ok) console.log(`mods: ${modId} version ${version} installed, asked by ${cleanRequestedBy(req.body?.requestedBy)}`);
  sendInstallResult(res, result);
}));

// the destinations remembered for a mod, for the review page of a later install
app.get("/admin/mods/library/:modId/destinations", checkToken, asyncHandler(async (req, res) => {
  sendInstallResult(res, await req.app.locals.installManager.destinationsOf(req.params.modId));
}));

app.post("/admin/mods/install/cancel", checkToken, express.json(), asyncHandler(async (req, res) => {
  // a download that runs is stopped first, so it cannot put a file into a cancelled job
  await req.app.locals.linkJob.cancel();
  sendInstallResult(res, await req.app.locals.installManager.cancel());
}));

// the state of the link download: waiting for a login, a password or a choice, or its progress
app.get("/admin/mods/install/link", checkToken, (req, res) => {
  res.json(req.app.locals.linkJob.status());
});

// starts a download from a link, or sends the next step of one that asked for a password or a choice
app.post("/admin/mods/install/link", checkToken, express.json(), (req, res) => {
  const { link, user, password, file } = req.body || {};
  if (typeof link !== "string" || link.length > 2000) return res.status(400).json({ error: "A link is needed.", code: "bad-link" });
  const text = (value) => (typeof value === "string" && value.length <= 500 ? value : undefined);
  const result = req.app.locals.linkJob.start({ link, user: text(user), password: text(password), file: text(file) });
  if (result.ok) return res.json(result);
  res.status(result.code === "bad-link" ? 400 : 409).json({ error: result.error, code: result.code });
});

app.post("/admin/mods/install/link/cancel", checkToken, express.json(), asyncHandler(async (req, res) => {
  res.json(await req.app.locals.linkJob.cancel());
}));

// section: restart one dcs server after a countdown

// how many folders a list of staged moves holds
const countFolders = (moves) => moves.reduce((total, move) => total + move.rels.length, 0);

// moves in the folders that wait for a restart, run right after a restart stopped the server
// see docs/Why.md#why-does-moving-a-folder-into-the-library-wait-for-a-restart
app.locals.afterServerStop = async (instanceName) => {
  const instanceDir = resolveInstanceDir(instanceName);
  // case: not a server folder, nothing to move
  if (instanceDir === null) return { done: 0, waiting: 0 };
  const engine = app.locals.modEngine;
  const result = await engine.applyPending({ instanceName, instanceDir });
  // case: moves ran, tell how many moved and how many still wait
  if (result.ok) return { done: countFolders(result.done), waiting: countFolders(result.waiting) };
  // case: another mod change runs just now, count what waits so it is tried again
  const state = await engine.serverState({ instanceName, instanceDir });
  return { done: 0, waiting: state.ok ? countFolders(state.pending) : 0 };
};

// one manager for the whole agent, tests swap it through app.locals
app.locals.restartManager = restart.createRestartManager({ afterStop: (instanceName) => app.locals.afterServerStop(instanceName) });

// the name shown in the agent log for who asked, never trusted for anything else
function cleanRequestedBy(value) {
  if (typeof value !== "string") return "unknown";
  return value.replace(/[^\x20-\x7e]/g, "?").slice(0, 64) || "unknown";
}

app.get("/admin/restart/:instanceName", checkToken, requireInstanceDir, (req, res) => {
  res.json(req.app.locals.restartManager.status(req.params.instanceName));
});

app.post("/admin/restart/:instanceName", checkToken, requireInstanceDir, express.json(), asyncHandler(async (req, res) => {
  const delayMinutes = req.body?.delayMinutes;
  // a whole number of minutes inside the allowed range
  if (!Number.isInteger(delayMinutes) || delayMinutes < 0 || delayMinutes > restart.MAX_DELAY_MINUTES) {
    return res.status(400).json({ error: `delayMinutes must be a whole number from 0 to ${restart.MAX_DELAY_MINUTES}.` });
  }
  const cleaned = restart.cleanTexts(req.body?.texts);
  if (cleaned.error) return res.status(400).json({ error: cleaned.error });

  // the warnings need the control port, a restart without them is refused
  const { webguiPort } = await readWebguiPort(req.instanceDir);
  if (webguiPort === null) {
    return res.status(409).json({ error: "No webgui_port is set for this server, so the players cannot be warned. Set one first." });
  }

  const result = await req.app.locals.restartManager.start({
    instanceName: req.params.instanceName,
    port: webguiPort,
    delayMinutes,
    texts: cleaned.texts,
    requestedBy: cleanRequestedBy(req.body?.requestedBy),
  });
  if (!result.ok) return res.status(result.code === "lookup-failed" ? 500 : 409).json({ error: result.error, code: result.code });
  res.status(202).json(result.status);
}));

app.post("/admin/restart/:instanceName/cancel", checkToken, requireInstanceDir, express.json(), asyncHandler(async (req, res) => {
  const result = await req.app.locals.restartManager.cancel(req.params.instanceName, cleanRequestedBy(req.body?.requestedBy));
  if (!result.ok) return res.status(409).json({ error: result.error, code: result.code });
  res.json(result.status);
}));

// express middleware: 502s an instance with no webgui_port set,
// instead of falling back to a port that may belong to another
// instance, see docs/Why.md#why-doesnt-the-webgui-proxy-fall-back-to-a-default-port
async function requireWebguiPort(req, res, next) {
  const { webguiPort } = await readWebguiPort(req.instanceDir);
  if (webguiPort === null) {
    return res.status(502).send("No webgui_port set for this instance. Assign one from /admin/servers/webgui-ports.");
  }
  req.webguiPort = webguiPort;
  next();
}

// the actual control-port proxy, routed per instance from above,
// since requireWebguiPort already guarantees req.webguiPort is set,
// so this never re-reads autoexec.cfg itself
const webguiProxyMiddleware = createProxyMiddleware({
  router: (req) => `http://127.0.0.1:${req.webguiPort}`,
  pathRewrite: (reqPath, req) => {
    const prefix = `/webgui/${req.params.instanceName}`;
    const rest = reqPath.startsWith(prefix) ? reqPath.slice(prefix.length) : reqPath;
    return rest || "/";
  },
  changeOrigin: true,
  on: {
    proxyReq(proxyReq) {
      // the bearer token checkToken already verified must not ride any
      // further than this agent, same for the browser's own cookie/origin
      proxyReq.removeHeader("authorization");
      proxyReq.removeHeader("cookie");
      proxyReq.removeHeader("origin");
    },
    error(err, req, res) {
      res.writeHead(502, { "Content-Type": "text/plain" });
      res.end(`Could not reach the DCS server: ${err.message}`);
    },
  },
});

app.use("/webgui/:instanceName", checkToken, requireInstanceDir, asyncHandler(requireWebguiPort), webguiProxyMiddleware);

// section: dcs install webgui bundle

// lets admins pull the webgui straight out of a dcs install on this host
// see docs/Why.md#why-isnt-the-dcs-install-path-confined-to-a-fixed-root

app.get("/dcs-install/webgui-bundle", checkToken, asyncHandler(async (req, res) => {
  const installPath = req.query.path;
  if (!installPath || typeof installPath !== "string") {
    return res.status(400).send("Missing path query parameter.");
  }

  const webguiDir = path.join(installPath, "WebGUI");
  try {
    await fs.access(path.join(webguiDir, "index.html"));
  } catch {
    return res.status(404).send(`No WebGUI folder found at ${webguiDir} (index.html missing).`);
  }

  res.set("Content-Type", "application/x-tar");
  const stream = tar.c({ cwd: webguiDir }, ["."]);
  // tar streams the whole directory as it reads it, after headers
  // are already streamed, so a failure here can only reset, not reply
  await pipeline(stream, res).catch((err) => res.destroy(err));
}));

// section: self-update, stage and commit

// relayed through the auth-gate since this host has no internet access
// see docs/Why.md#why-does-the-auth-gate-relay-the-agents-update

// side-effect-free, unlike keyRotation.js, which pulls in db.js's
// native sqlite, wrong for this standalone exe
// see docs/Why.md#why-does-the-agent-verify-the-staged-builds-signature-itself
const { PRIMARY_PUBLIC_KEY_PEM, SECONDARY_PUBLIC_KEY_PEM, INITIAL_KEY_ROTATED_AT } = require("./keyRotationConstants");
const { verifyKeyState } = require("./keyRotationVerify");

// pinned by install.ps1 next to agent-token.txt, same as
// resolveAgentToken's own token file, above
const AGENT_KEY_STATE_FILE = process.env.AGENT_KEY_STATE_FILE || path.join(path.dirname(process.execPath), "agent-key-state.json");

// write the trust state via a tmp file plus rename, so a crash or a
// concurrent read never sees a truncated file
function saveKeyState(state) {
  const tmpPath = `${AGENT_KEY_STATE_FILE}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  fsSync.writeFileSync(tmpPath, JSON.stringify(state), "utf8");
  fsSync.renameSync(tmpPath, AGENT_KEY_STATE_FILE);
}

// a pre-pin install migrating forward: copy a legacy slot-relative
// state file into the newly pinned path, once, if one exists there
// see docs/Why.md#why-does-the-agent-migrate-a-legacy-key-state-file
function migrateLegacyKeyStateFile() {
  if (!process.env.AGENT_KEY_STATE_FILE) return;
  if (fsSync.existsSync(AGENT_KEY_STATE_FILE)) return;
  const legacyPath = process.env.AGENT_KEY_STATE_FILE_LEGACY_PATH_OVERRIDE || path.join(path.dirname(process.execPath), "agent-key-state.json");
  try {
    fsSync.copyFileSync(legacyPath, AGENT_KEY_STATE_FILE);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
}

// read the persisted trust state, seeding it from the built-in keys
// on first run or if the file is missing/corrupt
function loadOrSeedKeyState() {
  migrateLegacyKeyStateFile();
  try {
    return JSON.parse(fsSync.readFileSync(AGENT_KEY_STATE_FILE, "utf8"));
  } catch (err) {
    if (err.code !== "ENOENT") {
      console.warn(`Could not read ${AGENT_KEY_STATE_FILE} (${err.message}), reseeding from the built-in keys.`);
    }
  }
  const seeded = {
    primary_public_key_pem: PRIMARY_PUBLIC_KEY_PEM,
    primary_rotated_at: INITIAL_KEY_ROTATED_AT,
    secondary_public_key_pem: SECONDARY_PUBLIC_KEY_PEM,
    secondary_rotated_at: INITIAL_KEY_ROTATED_AT,
  };
  saveKeyState(seeded);
  return seeded;
}

// loaded once at startup, same pattern as AGENT_TOKEN above, mutated
// in place and persisted whenever a relayed rotation record verifies
let agentKeyState = loadOrSeedKeyState();

// replay the gate-relayed rotation history into the trust state,
// same skip-older-than-trusted logic keyRotation.js's own checkKeyState
// has, applying (and persisting) each record that verifies
function applyKeyStateHistory(history) {
  for (const record of history) {
    const currentRotatedAt = agentKeyState[`${record.rotated_slot}_rotated_at`];
    // skip: already applied or older than what's trusted
    if (new Date(record.rotated_at).getTime() <= new Date(currentRotatedAt).getTime()) continue;
    if (verifyKeyState(record, agentKeyState)) {
      agentKeyState[`${record.rotated_slot}_public_key_pem`] = record.new_public_key_pem;
      agentKeyState[`${record.rotated_slot}_rotated_at`] = record.rotated_at;
      saveKeyState(agentKeyState);
    }
  }
}

// overrides the root for local dev/tests, where process.execPath
// points at node itself, not a packaged agent.exe next to a real
// "current" junction
const SELF_UPDATE_ROOT = process.env.AGENT_SELF_UPDATE_ROOT || path.dirname(path.dirname(process.execPath));
const CURRENT_LINK = path.join(SELF_UPDATE_ROOT, "current");
const RELEASES_DIR = path.join(SELF_UPDATE_ROOT, "releases");

// read which slot ("a" or "b") the current junction points at
function readActiveAgentSlot() {
  try {
    return path.basename(fsSync.readlinkSync(CURRENT_LINK)) === "b" ? "b" : "a";
  } catch (err) {
    return "a";
  }
}

// a separate route rather than a header on /self-update/stage: the
// full rotation history is unbounded, outgrowing a header's limit
// see docs/Why.md#why-does-relayagentupdate-post-the-key-state-history-instead-of-heading-it
app.post("/self-update/key-state", checkToken, express.json({ limit: "1mb" }), asyncHandler(async (req, res) => {
  const { history } = req.body;
  if (!Array.isArray(history)) return res.status(400).send("Malformed history in request body.");
  applyKeyStateHistory(history);
  res.json({ ok: true });
}));

// the staged build arrives as a raw binary body, not multipart, under
// its own fixed byte limit, independent of MAX_MISSION_BYTES
// see docs/Why.md#why-does-the-agents-self-update-upload-limit-have-its-own-fixed-constant
const MAX_SELF_UPDATE_BYTES = 150 * 1024 * 1024;
const selfUpdateUpload = express.raw({ type: "application/octet-stream", limit: MAX_SELF_UPDATE_BYTES });

app.post("/self-update/stage", checkToken, selfUpdateUpload, asyncHandler(async (req, res) => {
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) return res.status(400).send("No file body received.");

  const signedHeader = req.get("X-Manifest-Signed");
  const signature = req.get("X-Manifest-Signature");
  if (!signedHeader || !signature) return res.status(400).send("Missing X-Manifest-Signed/X-Manifest-Signature header.");
  let signed;
  try {
    signed = JSON.parse(signedHeader);
  } catch {
    return res.status(400).send("Malformed X-Manifest-Signed header.");
  }

  // verify against the (possibly just-rotated) trusted primary key,
  // never secondary, same rule as updateCheck.js's own verifyManifest
  const message = Buffer.from(JSON.stringify(signed));
  let manifestOk;
  try {
    const trustedKey = crypto.createPublicKey(agentKeyState.primary_public_key_pem);
    manifestOk = crypto.verify(null, message, trustedKey, Buffer.from(signature, "hex"));
  } catch {
    manifestOk = false;
  }
  if (!manifestOk) return res.status(400).send("Manifest signature verification failed.");

  const agentEntry = (signed.downloads || []).find((d) => d.artifact === "agent");
  if (!agentEntry) return res.status(400).send('Manifest has no download entry for "agent".');

  // hashes the received bytes against the signed manifest's own claim,
  // not a caller-supplied header, which is what actually authenticates
  // the upload, see docs/Why.md#why-does-the-agent-verify-the-staged-builds-signature-itself
  const actualSha256 = crypto.createHash("sha256").update(req.body).digest("hex");
  if (actualSha256 !== agentEntry.sha256) {
    return res.status(400).send(`sha256 mismatch (expected ${agentEntry.sha256}, got ${actualSha256}).`);
  }

  // the gate's own downgrade guard only protects callers going through
  // it; 409 (not 400) marks a validly signed old manifest as stale
  // see docs/Why.md#why-does-the-agent-also-check-the-offered-version-at-self-updatestage
  if (!isVersionGreater(signed.version, AGENT_VERSION)) {
    return res.status(409).send(`Offered version ${signed.version} is not newer than the current ${AGENT_VERSION}, refusing to stage.`);
  }

  const idleSlot = otherSlot(readActiveAgentSlot());
  const slotDir = path.join(RELEASES_DIR, idleSlot);
  await fs.mkdir(slotDir, { recursive: true });
  const finalPath = path.join(slotDir, "agent.exe");
  const tmpPath = `${finalPath}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.writeFile(tmpPath, req.body);
    // atomic write, same reasoning as the mission upload above
    await fs.rename(tmpPath, finalPath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true });
    return res.status(500).send(`Could not stage update: ${err.message}`);
  }
  res.json({ ok: true, slot: idleSlot });
}));

app.post("/self-update/commit", checkToken, asyncHandler(async (req, res) => {
  const idleSlot = otherSlot(readActiveAgentSlot());
  const idleSlotDir = path.join(RELEASES_DIR, idleSlot);
  if (!fsSync.existsSync(path.join(idleSlotDir, "agent.exe"))) {
    return res.status(400).send(`No staged build in slot ${idleSlot}. Stage one first.`);
  }

  // build the new junction under a temp name first, so a failure here
  // leaves the existing current untouched
  // see docs/Why.md#why-does-the-commit-handler-build-the-junction-under-a-temp-name-first
  const tempLinkPath = `${CURRENT_LINK}.new`;
  try {
    await fs.rm(tempLinkPath, { force: true });
    await fs.symlink(idleSlotDir, tempLinkPath, "junction");
  } catch (err) {
    return res.status(500).send(`Could not flip to the new build: ${err.message}`);
  }

  try {
    await fs.rm(CURRENT_LINK, { force: true });
    await fs.rename(tempLinkPath, CURRENT_LINK);
  } catch (err) {
    console.error(`Could not move ${tempLinkPath} into place as ${CURRENT_LINK}: ${err.message}. The known-good junction is still at ${tempLinkPath}; rename it to "current" and restart manually.`);
    return res.status(500).send(`Could not flip to the new build: ${err.message}`);
  }

  // deliberate restart, not a crash, see docs/Why.md#why-does-the-agent-use-a-current-junction-instead-of-nssms-own-config
  // skip-exit exists only so a test's http round trip survives it
  if (!process.env.AGENT_SELF_UPDATE_SKIP_EXIT) res.on("finish", () => process.exit(1));
  res.json({ ok: true, activeSlot: idleSlot });
}));

// section: logs, a tail of this agent's own log file
// nssm's own appstdout/appstderr redirection (install.ps1) is what
// actually writes and rotates agent_log_file, this just reads it back

app.get("/logs", checkToken, asyncHandler(async (req, res) => {
  let entries;
  try {
    entries = readTailEntries(AGENT_LOG_FILE, AGENT_LOG_TAIL_BYTES);
  } catch (err) {
    return res.status(500).send(`Could not read ${AGENT_LOG_FILE}: ${err.message}`);
  }
  // a parsed line reconstructs byte-for-byte for the raw-fallback case,
  // and to an equivalent ndjson line otherwise, so the client still
  // gets one ndjson (or raw) line per entry
  const lines = entries
    .slice(-MAX_LOG_READ_LINES)
    .map((e) => (e.level === "raw" ? e.msg : JSON.stringify({ t: e.t, level: e.level, msg: e.msg })));
  res.type("text/plain").send(lines.join("\n"));
}));

// anything not matched above is a plain 404
app.use((req, res) => res.status(404).send("Not found."));

// must be registered last, after every route and the 404 above
// see docs/Why.md#why-does-every-async-handler-need-asynchandler
app.use(errorHandler);

// only listen when run directly, tests import the app instead
// see docs/Why.md#why-doesnt-the-control-port-proxy-handle-websocket-upgrades
if (require.main === module) {
  // undefined (bind-all) unless install.ps1 narrowed it with
  // -AgentBindAddress, see docs/Why.md#why-are-bind-address-and-firewall-remote-address-two-separate-install-params
  const bindAddress = process.env.AGENT_BIND_ADDRESS || undefined;
  // waits for an address that is not up yet, see
  // docs/Why.md#why-does-the-agent-wait-for-its-bind-address-instead-of-exiting
  // staging that a crash left behind is removed, the archives in it are gone anyway
  app.locals.installManager.recover().catch((err) => console.error(`mods: staging cleanup failed: ${err.message}`));
  // a mod switch that a crash cut off is undone before anything else
  app.locals.modEngine
    .recover()
    .then((undone) => undone.length && console.warn(`mods: undid ${undone.length} unfinished change(s): ${undone.join(", ")}`))
    .catch((err) => console.error(`mods: recovery failed: ${err.message}`));
  // folders that waited for a restart move in when the server is down, a held one keeps waiting
  app.locals.modEngine
    .pendingInstances()
    .then(async (names) => {
      for (const instanceName of names) {
        const instanceDir = resolveInstanceDir(instanceName);
        if (instanceDir === null) continue;
        const result = await app.locals.modEngine.applyPending({ instanceName, instanceDir });
        if (result.ok && result.done.length) console.log(`mods: ${instanceName} moved ${countFolders(result.done)} staged folder(s) into the library at start`);
      }
    })
    .catch((err) => console.error(`mods: staged moves at start failed: ${err.message}`));
  listenWithRetry({ server: http.createServer(app), port: PORT, address: bindAddress }).then(() => {
    console.log(`mission-agent listening on ${bindAddress || "0.0.0.0"}:${PORT}`);
  });
  process.on("unhandledRejection", (reason) => logFatalAndExit("unhandledRejection", reason));
  process.on("uncaughtException", (err) => logFatalAndExit("uncaughtException", err));
}

// expose the express app itself, for both real use and tests
module.exports = app;
