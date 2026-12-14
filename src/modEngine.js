// the mod library on the dcs host and the switching of mods on and off per
// server, runs inside the windows mission agent and touches only files
// under the saved games root
// see docs/Why.md#why-does-the-agent-keep-mods-in-one-library-and-link-them-into-servers

const fs = require("node:fs/promises");
const path = require("node:path");

// section: constants

// the library folder under the saved games root, never an instance name
const LIBRARY_DIR_NAME = "_mod-library";
// the library's folder for what is on per server, and for journals
const STATE_DIR_NAME = "_state";
// folders of an instance where a mod's own folder is linked, as <root>/<group>/<name>
const LINK_ROOTS = ["Mods", "CoreMods", "Liveries"];
// folders of an instance that a mod may never write into
const FORBIDDEN_ROOTS = ["config", "logs", LIBRARY_DIR_NAME.toLowerCase()];
// a mod id or version id, one folder name, never starts with a dot or underscore
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const DEFAULT_ADOPT_VERSION = "1";
// the errors windows gives for a rename of a folder that holds a file open
const LOCK_CODES = ["EPERM", "EBUSY", "EACCES"];
// the longest display name of a mod, the same as the install page takes
const MAX_NAME_LENGTH = 100;
// how many folders one move into the library may hold
const MAX_ADOPT_FOLDERS = 10;

// section: small helpers

// one failed operation as the routes hand it on
function fail(code, error) {
  return { ok: false, code, error };
}

// true when a folder name from a request is safe to join into a path
function isSafeSegment(segment) {
  return typeof segment === "string" && segment !== "" && segment !== "." && segment !== ".." && !/[\\/:*?"<>|\0]/.test(segment);
}

// lstat that answers null for a missing path, never follows a link
async function lstatOrNull(target) {
  try {
    return await fs.lstat(target);
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
    throw err;
  }
}

// splits a hand-installed folder path of the form <root>/<group>/<name>, null for anything else
function splitModRel(rel) {
  const parts = typeof rel === "string" ? rel.split("/") : [];
  return parts.length === 3 && LINK_ROOTS.includes(parts[0]) && parts.every(isSafeSegment) ? parts : null;
}

// the id a folder name turns into when a mod is moved into the library
function idFromFolderName(name) {
  const cleaned = String(name).replace(/[^A-Za-z0-9_.-]/g, "_").replace(/^[^A-Za-z0-9]+/, "");
  return cleaned.slice(0, 64);
}

// writes a json file through a temp file and a rename, so a crash leaves the old one
async function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
  await fs.rename(tmp, file);
}

// reads a json file, or the fallback when it is missing
async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return fallback;
    throw err;
  }
}

// section: the engine

// one engine per agent, savedGamesRoot is the folder that holds the instances
// now is injected so tests need no clock
function createModEngine({ savedGamesRoot, now = Date.now }) {
  const root = path.resolve(savedGamesRoot);
  const libraryRoot = path.join(root, LIBRARY_DIR_NAME);
  const stateDir = path.join(libraryRoot, STATE_DIR_NAME);
  // one change at a time, a second one is refused
  let busy = false;
  // the versions a download holds open, "<mod>/<version>" with the number of downloads
  const downloading = new Map();

  // section: paths

  const modDir = (modId) => path.join(libraryRoot, modId);
  const versionDir = (modId, version) => path.join(libraryRoot, modId, "versions", version);
  const stateFile = (instanceName) => path.join(stateDir, `${instanceName}.json`);
  const journalFile = (instanceName) => path.join(stateDir, `${instanceName}.journal.json`);
  const pendingFile = (instanceName) => path.join(stateDir, `${instanceName}.pending.json`);

  // makes sure the library and its state folder exist and are real folders
  async function ensureLibrary() {
    const existing = await lstatOrNull(libraryRoot);
    if (existing && !existing.isDirectory()) throw new Error("The mod library path is not a folder.");
    await fs.mkdir(stateDir, { recursive: true });
  }

  // true when a link points into the library, so it is one the engine made
  async function isLibraryLink(target) {
    const stat = await lstatOrNull(target);
    if (!stat || !stat.isSymbolicLink()) return false;
    const pointsTo = path.resolve(path.dirname(target), await fs.readlink(target));
    return pointsTo === libraryRoot || pointsTo.startsWith(libraryRoot + path.sep);
  }

  // removes a link and never what it points at
  async function removeLink(target) {
    try {
      await fs.unlink(target);
    } catch (err) {
      // case: a windows junction is removed like an empty folder
      if (err.code === "EPERM" || err.code === "EISDIR") await fs.rmdir(target);
      else throw err;
    }
  }

  // section: state

  // what is on for one server, nothing when no file exists yet
  async function readState(instanceName) {
    const state = await readJson(stateFile(instanceName), null);
    return state && typeof state === "object" && state.enabled ? state : { enabled: {}, changedAt: null };
  }

  // saves what is on for one server
  async function writeState(instanceName, state) {
    await ensureLibrary();
    await writeJsonAtomic(stateFile(instanceName), state);
  }

  // the state of every server that has one, by instance name
  async function readAllStates() {
    const states = {};
    let names;
    try {
      names = await fs.readdir(stateDir);
    } catch (err) {
      if (err.code === "ENOENT") return states;
      throw err;
    }
    for (const name of names) {
      if (!name.endsWith(".json") || name.endsWith(".journal.json") || name.endsWith(".pending.json")) continue;
      const instanceName = name.slice(0, -".json".length);
      states[instanceName] = await readState(instanceName);
    }
    return states;
  }

  // every path a server's mods own, by relative path with the mod that owns it
  function ownedPaths(state) {
    const owned = new Map();
    for (const [modId, entry] of Object.entries(state.enabled)) {
      for (const rel of [...entry.links, ...entry.copies]) owned.set(rel, modId);
    }
    return owned;
  }

  // section: moves that wait for a restart
  // see docs/Why.md#why-does-moving-a-folder-into-the-library-wait-for-a-restart

  // the moves waiting on one server, none when no file exists yet
  async function readPending(instanceName) {
    const data = await readJson(pendingFile(instanceName), null);
    const entries = data && Array.isArray(data.entries) ? data.entries : [];
    // case: an entry from before a move could hold several folders has one rel
    return entries.map((entry) => (Array.isArray(entry.rels) ? entry : { ...entry, rels: [entry.rel] }));
  }

  // saves the moves waiting on one server, an empty list removes the file
  async function writePending(instanceName, entries) {
    // case: nothing waits any more
    if (entries.length === 0) {
      await fs.rm(pendingFile(instanceName), { force: true });
      return;
    }
    await ensureLibrary();
    await writeJsonAtomic(pendingFile(instanceName), { entries });
  }

  // section: the plan for one mod version

  // walks a version folder and lists what goes where, links for a mod's own
  // folder and file copies for everything else
  async function buildPlan(source) {
    const ops = [];
    // reads one folder level, rel is the path under the instance
    async function walk(rel) {
      const parts = rel === "" ? [] : rel.split("/");
      const entries = await fs.readdir(path.join(source, ...parts), { withFileTypes: true });
      for (const entry of entries) {
        const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
        if (entry.isSymbolicLink()) throw new Error(`The version holds a link at ${childRel}.`);
        // case: a folder a mod may never write into
        if (parts.length === 0 && FORBIDDEN_ROOTS.includes(entry.name.toLowerCase())) {
          throw new Error(`The mod wants to write into ${entry.name}, which a mod may not do.`);
        }
        // case: the mod's own folder, one link
        if (entry.isDirectory() && parts.length === 2 && LINK_ROOTS.includes(parts[0])) {
          ops.push({ type: "link", rel: childRel });
        // case: any other folder, look inside
        } else if (entry.isDirectory()) {
          await walk(childRel);
        // case: a plain file, copied
        } else if (entry.isFile()) {
          ops.push({ type: "copy", rel: childRel });
        } else {
          throw new Error(`The version holds something that is not a file or folder at ${childRel}.`);
        }
      }
    }
    await walk("");
    return ops;
  }

  // checks every planned path against the instance, returns the first problem or null
  async function findConflict(instanceDir, ops, owned) {
    for (const op of ops) {
      const parts = op.rel.split("/");
      let current = instanceDir;
      // each folder on the way must be missing or a real folder
      for (let i = 0; i < parts.length - 1; i += 1) {
        current = path.join(current, parts[i]);
        const stat = await lstatOrNull(current);
        if (!stat) break;
        if (stat.isSymbolicLink()) return `${parts.slice(0, i + 1).join("/")} is a link, nothing is written through links.`;
        if (!stat.isDirectory()) return `${parts.slice(0, i + 1).join("/")} is a file where a folder is needed.`;
      }
      const target = path.join(instanceDir, ...parts);
      if (await lstatOrNull(target)) {
        const owner = owned.get(op.rel);
        return owner ? `${op.rel} is already used by the mod ${owner}.` : `${op.rel} already exists on this server, it is not overwritten.`;
      }
    }
    return null;
  }

  // section: switching on

  // makes the folders on the way, returns the ones it created
  async function makeParents(instanceDir, rel, created) {
    const parts = rel.split("/").slice(0, -1);
    let current = instanceDir;
    for (let i = 0; i < parts.length; i += 1) {
      current = path.join(current, parts[i]);
      if (!(await lstatOrNull(current))) {
        await fs.mkdir(current);
        created.push(parts.slice(0, i + 1).join("/"));
      }
    }
  }

  // removes what a half done switch-on made, never anything else
  async function rollback(instanceDir, made, createdDirs) {
    for (const rel of [...made].reverse()) {
      const target = path.join(instanceDir, ...rel.split("/"));
      try {
        if (await isLibraryLink(target)) await removeLink(target);
        else await fs.unlink(target);
      } catch {
        // case: already gone
      }
    }
    for (const rel of [...createdDirs].reverse()) {
      try {
        await fs.rmdir(path.join(instanceDir, ...rel.split("/")));
      } catch {
        // case: not empty or gone, leave it
      }
    }
  }

  // puts one version of a mod onto one server, all or nothing
  async function switchOn(instanceName, instanceDir, modId, version) {
    const state = await readState(instanceName);
    // case: this mod is on already, the caller switches the version instead
    if (state.enabled[modId]) return fail("already-on", `${modId} is already on, version ${state.enabled[modId].version}.`);
    const source = versionDir(modId, version);
    const sourceStat = await lstatOrNull(source);
    // case: no such version in the library
    if (!sourceStat || !sourceStat.isDirectory() || sourceStat.isSymbolicLink()) return fail("no-version", `${modId} has no version ${version} in the library.`);

    let ops;
    try {
      ops = await buildPlan(source);
    } catch (err) {
      return fail("bad-version", err.message);
    }
    // case: a version without any file
    if (ops.length === 0) return fail("empty-version", `Version ${version} of ${modId} holds no files.`);
    const conflict = await findConflict(instanceDir, ops, ownedPaths(state));
    // case: something is in the way, nothing is written
    if (conflict) return fail("conflict", conflict);

    await ensureLibrary();
    // the journal names what is about to be made, so a crash can be undone
    await writeJsonAtomic(journalFile(instanceName), { modId, version, planned: ops.map((op) => op.rel), startedAt: now() });
    const made = [];
    const createdDirs = [];
    try {
      for (const op of ops) {
        await makeParents(instanceDir, op.rel, createdDirs);
        const target = path.join(instanceDir, ...op.rel.split("/"));
        const from = path.join(source, ...op.rel.split("/"));
        // case: a mod folder, a link
        if (op.type === "link") await fs.symlink(from, target, "junction");
        // case: a file, copied and never overwriting
        else await fs.copyFile(from, target, fs.constants.COPYFILE_EXCL);
        made.push(op.rel);
      }
    } catch (err) {
      await rollback(instanceDir, made, createdDirs);
      await fs.rm(journalFile(instanceName), { force: true });
      return fail("failed", `Switching on failed and was undone: ${err.message}`);
    }
    state.enabled[modId] = {
      version,
      links: ops.filter((op) => op.type === "link").map((op) => op.rel),
      copies: ops.filter((op) => op.type === "copy").map((op) => op.rel),
      dirs: createdDirs,
      since: now(),
    };
    state.changedAt = now();
    await writeState(instanceName, state);
    await fs.rm(journalFile(instanceName), { force: true });
    return { ok: true, version, links: state.enabled[modId].links.length, copies: state.enabled[modId].copies.length };
  }

  // section: switching off

  // takes one mod off one server, what is not ours stays
  async function switchOff(instanceName, instanceDir, modId) {
    const state = await readState(instanceName);
    const entry = state.enabled[modId];
    // case: it is not on
    if (!entry) return fail("not-on", `${modId} is not on for this server.`);
    const left = [];
    for (const rel of entry.links) {
      const target = path.join(instanceDir, ...rel.split("/"));
      // case: still our link, remove it and nothing behind it
      if (await isLibraryLink(target)) await removeLink(target);
      // case: gone already
      else if (!(await lstatOrNull(target))) continue;
      // case: replaced by something that is not our link, leave it alone
      else left.push(rel);
    }
    for (const rel of entry.copies) {
      const target = path.join(instanceDir, ...rel.split("/"));
      const stat = await lstatOrNull(target);
      if (stat && stat.isFile()) await fs.unlink(target);
    }
    for (const rel of [...entry.dirs].reverse()) {
      try {
        await fs.rmdir(path.join(instanceDir, ...rel.split("/")));
      } catch {
        // case: not empty or gone, leave it
      }
    }
    delete state.enabled[modId];
    state.changedAt = now();
    await writeState(instanceName, state);
    return { ok: true, left };
  }

  // runs one change with the one-at-a-time guard
  async function exclusive(work) {
    // case: another change is running
    if (busy) return fail("busy", "Another mod change is running, try again in a moment.");
    busy = true;
    try {
      return await work();
    } finally {
      busy = false;
    }
  }

  // validates an id pair from a request
  function checkIds(modId, version) {
    if (typeof modId !== "string" || !ID_RE.test(modId)) return fail("bad-id", "The mod id is not valid.");
    if (version !== undefined && (typeof version !== "string" || !ID_RE.test(version))) return fail("bad-id", "The version is not valid.");
    return null;
  }

  // the instance folder must be a real folder
  async function checkInstance(instanceDir) {
    const stat = await lstatOrNull(instanceDir);
    if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return fail("no-instance", "The server folder was not found.");
    return null;
  }

  // switches a mod on, or moves it to another version when it is on
  async function enable({ instanceName, instanceDir, modId, version }) {
    // case: a switch-on always names a version
    if (version === undefined) return fail("bad-id", "The version is not valid.");
    const bad = checkIds(modId, version) || (await checkInstance(instanceDir));
    if (bad) return bad;
    return exclusive(async () => {
      const state = await readState(instanceName);
      const current = state.enabled[modId];
      // case: already on this version
      if (current && current.version === version) return { ok: true, version, unchanged: true };
      // case: on another version, switch off first and put the old one back on failure
      if (current) {
        const off = await switchOff(instanceName, instanceDir, modId);
        if (!off.ok) return off;
        const on = await switchOn(instanceName, instanceDir, modId, version);
        if (!on.ok) {
          const back = await switchOn(instanceName, instanceDir, modId, current.version);
          return fail(on.code, `${on.error}${back.ok ? " The old version is on again." : " The old version could not be put back."}`);
        }
        return on;
      }
      // case: not on yet
      return switchOn(instanceName, instanceDir, modId, version);
    });
  }

  // switches a mod off
  async function disable({ instanceName, instanceDir, modId }) {
    const bad = checkIds(modId) || (await checkInstance(instanceDir));
    if (bad) return bad;
    return exclusive(() => switchOff(instanceName, instanceDir, modId));
  }

  // section: the library

  // every mod with its versions, and the servers each version is on
  async function listLibrary() {
    const states = await readAllStates();
    const mods = [];
    let names = [];
    try {
      names = await fs.readdir(libraryRoot);
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    for (const modId of names.sort()) {
      if (!ID_RE.test(modId)) continue;
      const dir = modDir(modId);
      const stat = await lstatOrNull(dir);
      if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) continue;
      const meta = await readJson(path.join(dir, "mod.json"), {});
      let versionNames = [];
      try {
        versionNames = await fs.readdir(path.join(dir, "versions"));
      } catch (err) {
        if (err.code !== "ENOENT") throw err;
      }
      const versions = versionNames
        .filter((v) => ID_RE.test(v))
        .sort()
        .map((version) => ({
          id: version,
          folders: [],
          enabledOn: Object.entries(states)
            .filter(([, state]) => state.enabled[modId] && state.enabled[modId].version === version)
            .map(([instanceName]) => instanceName),
        }));
      // each version lists its own folders, the ones a switch-on links
      for (const v of versions) v.folders = await listOwnFolders(versionDir(modId, v.id));
      mods.push({ id: modId, name: typeof meta.name === "string" && meta.name ? meta.name : modId, versions });
    }
    return { mods };
  }

  // the mod folders of one version, as <root>/<group>/<name>, found two levels down without reading deeper
  async function listOwnFolders(versionPath) {
    const found = [];
    // the plain subfolders of one folder, none when it is missing
    const folderNames = async (dir) => {
      try {
        return (await fs.readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory() && !e.isSymbolicLink()).map((e) => e.name);
      } catch {
        return [];
      }
    };
    for (const rootName of LINK_ROOTS) {
      for (const group of await folderNames(path.join(versionPath, rootName))) {
        for (const name of await folderNames(path.join(versionPath, rootName, group))) found.push(`${rootName}/${group}/${name}`);
      }
    }
    return found;
  }

  // the path of a name that may differ in case on disk, null when a part is missing
  async function findIgnoringCase(base, segments) {
    let current = base;
    for (const segment of segments) {
      let names = [];
      try {
        names = await fs.readdir(current);
      } catch {
        return null;
      }
      const hit = names.find((name) => name.toLowerCase() === segment.toLowerCase());
      if (!hit) return null;
      current = path.join(current, hit);
    }
    return current;
  }

  // sets the display name of a mod, the id and every file stay as they are
  // see docs/Why.md#why-can-a-mod-be-renamed-but-not-its-id
  async function renameMod({ modId, name }) {
    const bad = checkIds(modId);
    if (bad) return bad;
    const clean = typeof name === "string" ? name.trim() : "";
    // case: no name, too long, or a control character in it
    if (clean === "" || clean.length > MAX_NAME_LENGTH || /[\u0000-\u001f\u007f]/.test(clean)) {
      return fail("bad-name", `The name needs 1 to ${MAX_NAME_LENGTH} characters and no control character.`);
    }
    return exclusive(async () => {
      const dir = modDir(modId);
      const stat = await lstatOrNull(dir);
      // case: no such mod
      if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return fail("not-found", `${modId} is not in the library.`);
      const metaFile = path.join(dir, "mod.json");
      const meta = await readJson(metaFile, {});
      await writeJsonAtomic(metaFile, { ...(meta && typeof meta === "object" ? meta : {}), name: clean });
      return { ok: true, modId, name: clean };
    });
  }

  // deletes one version, or the whole mod with no version given, while no server has it on
  async function deleteFromLibrary({ modId, version }) {
    const bad = checkIds(modId, version);
    if (bad) return bad;
    return exclusive(async () => {
      const states = await readAllStates();
      const users = Object.entries(states)
        .filter(([, state]) => state.enabled[modId] && (version === undefined || state.enabled[modId].version === version))
        .map(([instanceName]) => instanceName);
      // case: a server runs it
      if (users.length) return fail("in-use", `${modId} is on for ${users.join(", ")}. Switch it off there first.`);
      // case: a download reads it, a delete half way through would cut the zip
      const held = [...downloading.keys()].some((key) => (version === undefined ? key.startsWith(`${modId}/`) : key === `${modId}/${version}`));
      if (held) return fail("busy", "A download of this mod is running. Try again when it is done.");
      const dir = version === undefined ? modDir(modId) : versionDir(modId, version);
      const stat = await lstatOrNull(dir);
      if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return fail("not-found", "Nothing to delete.");
      await fs.rm(dir, { recursive: true });
      // case: the last version went, the mod goes with it
      if (version !== undefined) {
        let rest = [];
        try {
          rest = await fs.readdir(path.join(modDir(modId), "versions"));
        } catch {
          rest = [];
        }
        if (rest.length === 0) await fs.rm(modDir(modId), { recursive: true, force: true });
      }
      return { ok: true };
    });
  }

  // section: changing where a folder lands

  // moves a mod's own folder to another place inside one version, so a switch-on links it there
  // from and to are <root>/<group>/<name>, the version is off on every server and no download holds it
  async function moveFolder({ modId, version, from, to }) {
    const bad = checkIds(modId, version);
    if (bad) return bad;
    // case: a version is needed
    if (version === undefined) return fail("bad-id", "The version is not valid.");
    const source = splitModRel(from);
    const dest = splitModRel(to);
    // case: a path that is not <root>/<group>/<name> with a root a mod may use
    if (!source || !dest) return fail("bad-path", `A folder is written like ${LINK_ROOTS[0]}/<group>/<name>, the first part is one of ${LINK_ROOTS.join(", ")}.`);
    // case: the folder would stay where it is
    if (from.toLowerCase() === to.toLowerCase()) return fail("bad-path", "The folder is there already.");
    return exclusive(async () => {
      const users = Object.entries(await readAllStates())
        .filter(([, state]) => state.enabled[modId] && state.enabled[modId].version === version)
        .map(([instanceName]) => instanceName);
      // case: a server runs it, its links point at the old place
      if (users.length) return fail("in-use", `${modId} version ${version} is on for ${users.join(", ")}. Switch it off there first.`);
      // case: a download reads it
      if (downloading.has(`${modId}/${version}`)) return fail("busy", "A download of this mod is running. Try again when it is done.");
      const versionPath = versionDir(modId, version);
      const stat = await lstatOrNull(versionPath);
      // case: that version is not in the library
      if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return fail("no-version", `${modId} version ${version} is not in the library.`);
      const fromPath = path.join(versionPath, ...source);
      const fromStat = await lstatOrNull(fromPath);
      // case: the folder is not in the version
      if (!fromStat || !fromStat.isDirectory() || fromStat.isSymbolicLink()) return fail("not-found", `${from} is not a folder of ${modId} version ${version}.`);
      // case: something sits at the destination, in any letter case
      if (await findIgnoringCase(versionPath, dest)) return fail("exists", `${to} is in ${modId} version ${version} already.`);
      const toPath = path.join(versionPath, ...dest);
      try {
        await fs.mkdir(path.dirname(toPath), { recursive: true });
        await fs.rename(fromPath, toPath);
      } catch (err) {
        // case: a file inside is in use, most likely by the running server
        if (LOCK_CODES.includes(err.code)) return fail("locked", `A file in ${from} is in use, most likely by the running server (${err.code}). Stop the server and try again.`);
        return fail("failed", `The folder could not be moved: ${err.message}`);
      }
      // the group and the root it left are removed when nothing else is in them
      for (const emptied of [path.dirname(fromPath), path.dirname(path.dirname(fromPath))]) {
        try {
          await fs.rmdir(emptied);
        } catch {
          // case: not empty or gone, leave it
        }
      }
      // remembered destinations that named the old place follow the folder
      const destinationsFile = path.join(modDir(modId), "destinations.json");
      const remembered = await readJson(destinationsFile, null);
      if (remembered && remembered.destinations && typeof remembered.destinations === "object") {
        let changed = false;
        for (const [key, value] of Object.entries(remembered.destinations)) {
          if (value === from) {
            remembered.destinations[key] = to;
            changed = true;
          }
        }
        if (changed) await writeJsonAtomic(destinationsFile, remembered);
      }
      return { ok: true, modId, version, from, to };
    });
  }

  // section: merging two mods
  // see docs/Why.md#why-does-a-merge-need-the-server-stopped

  // the journal of a merge that is running, undone or finished when the agent starts
  const mergeJournalDir = () => path.join(stateDir, "_merge");
  const mergeJournalFile = () => path.join(mergeJournalDir(), "journal.json");

  // true when a path lies inside the library, so a journal cannot send a rename elsewhere
  const insideLibrary = (target) => path.resolve(target).startsWith(libraryRoot + path.sep);

  // lists the renames that move one version tree into another, one for each entry the target lacks
  // answers the first path the two trees share, or null when they fit together
  async function planMerge(from, to, rel, moves) {
    let targetNames = new Map();
    try {
      targetNames = new Map((await fs.readdir(to)).map((name) => [name.toLowerCase(), name]));
    } catch (err) {
      if (err.code !== "ENOENT" && err.code !== "ENOTDIR") throw err;
    }
    for (const entry of await fs.readdir(from, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      // case: a link or a special file is never moved
      if (entry.isSymbolicLink() || !(entry.isDirectory() || entry.isFile())) return `${childRel} is a link or a special file.`;
      const existing = targetNames.get(entry.name.toLowerCase());
      // case: the target has nothing of that name, one rename takes it
      if (!existing) {
        moves.push({ from: path.join(from, entry.name), to: path.join(to, entry.name) });
        continue;
      }
      const toPath = path.join(to, existing);
      const toStat = await lstatOrNull(toPath);
      // case: a folder on both sides, look inside
      if (entry.isDirectory() && toStat && toStat.isDirectory() && !toStat.isSymbolicLink()) {
        const inner = await planMerge(path.join(from, entry.name), toPath, childRel, moves);
        if (inner) return inner;
        continue;
      }
      // case: a file on both sides, or a file against a folder
      return `${childRel} is in both mods.`;
    }
    return null;
  }

  // true when a folder holds any file or other entry that is not a folder, at any depth
  async function holdsFiles(dir) {
    let entries = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (err.code === "ENOENT") return false;
      throw err;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) return true;
      if (await holdsFiles(path.join(dir, entry.name))) return true;
    }
    return false;
  }

  // after every move: drops the emptied source version, the source mod when no version is left, and the journal
  async function finishMerge(journal) {
    const sourceVersionDir = versionDir(journal.sourceId, journal.sourceVersion);
    // case: a file is left in the source, nothing is deleted
    if (!(await holdsFiles(sourceVersionDir))) await fs.rm(sourceVersionDir, { recursive: true, force: true });
    let rest = [];
    try {
      rest = await fs.readdir(path.join(modDir(journal.sourceId), "versions"));
    } catch {
      rest = [];
    }
    const sourceRemoved = rest.length === 0;
    // case: the last version of the source went, the mod goes with it
    if (sourceRemoved) await fs.rm(modDir(journal.sourceId), { recursive: true, force: true });
    await fs.rm(mergeJournalFile(), { force: true });
    return { targetId: journal.targetId, targetVersion: journal.targetVersion, sourceRemoved };
  }

  // puts moved entries back, last first, answers false when one could not go back
  async function undoMoves(moves) {
    let all = true;
    for (const move of [...moves].reverse()) {
      try {
        if (insideLibrary(move.from) && insideLibrary(move.to) && (await lstatOrNull(move.to)) && !(await lstatOrNull(move.from))) await fs.rename(move.to, move.from);
      } catch {
        all = false;
      }
    }
    return all;
  }

  // folds one version of a mod into a version of another mod, all or nothing
  // the version holds files a server may have open, so a locked rename puts everything back
  async function mergeMods({ sourceId, sourceVersion, targetId, targetVersion }) {
    const bad = checkIds(sourceId, sourceVersion) || checkIds(targetId, targetVersion);
    if (bad) return bad;
    // case: a version is needed on both sides
    if (sourceVersion === undefined || targetVersion === undefined) return fail("bad-id", "The version is not valid.");
    // case: a mod cannot merge into itself
    if (sourceId === targetId) return fail("same-mod", "A mod cannot be merged into itself.");
    return exclusive(async () => {
      const states = await readAllStates();
      for (const [id, version] of [[sourceId, sourceVersion], [targetId, targetVersion]]) {
        const users = Object.entries(states)
          .filter(([, state]) => state.enabled[id] && state.enabled[id].version === version)
          .map(([instanceName]) => instanceName);
        // case: a server runs it
        if (users.length) return fail("in-use", `${id} version ${version} is on for ${users.join(", ")}. Switch it off there first.`);
        // case: a download reads it
        if (downloading.has(`${id}/${version}`)) return fail("busy", `A download of ${id} is running. Try again when it is done.`);
        const stat = await lstatOrNull(versionDir(id, version));
        // case: that version is not in the library
        if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return fail("no-version", `${id} version ${version} is not in the library.`);
      }
      const moves = [];
      const shared = await planMerge(versionDir(sourceId, sourceVersion), versionDir(targetId, targetVersion), "", moves);
      // case: the two share a path, nothing is moved
      if (shared) return fail("conflict", `${shared} Nothing was moved.`);
      // case: the source holds nothing to move
      if (moves.length === 0) return fail("empty-version", `${sourceId} version ${sourceVersion} holds no files.`);
      await ensureLibrary();
      await fs.mkdir(mergeJournalDir(), { recursive: true });
      const journal = { sourceId, sourceVersion, targetId, targetVersion, moves, phase: "moving", startedAt: now() };
      await writeJsonAtomic(mergeJournalFile(), journal);
      const done = [];
      for (const move of moves) {
        try {
          await fs.rename(move.from, move.to);
          done.push(move);
        } catch (err) {
          // case: a rename failed, what moved goes back and the journal goes with it
          const back = await undoMoves(done);
          if (back) await fs.rm(mergeJournalFile(), { force: true });
          const unfinished = back ? "" : " Some files could not be put back, the agent puts them back when it starts again.";
          // case: a file inside is in use, most likely by the running server
          if (LOCK_CODES.includes(err.code)) return fail("locked", `A file in ${sourceId} is in use, most likely by the running server (${err.code}). Stop the server and try again.${unfinished}`);
          return fail("failed", `The mods could not be merged: ${err.message}.${unfinished}`);
        }
      }
      await writeJsonAtomic(mergeJournalFile(), { ...journal, phase: "moved" });
      return { ok: true, ...(await finishMerge(journal)) };
    });
  }

  // undoes or finishes a merge that a crash cut off
  async function recoverMerge() {
    const journal = await readJson(mergeJournalFile(), null);
    if (!journal || typeof journal !== "object") return [];
    const label = `merge of ${journal.sourceId} into ${journal.targetId}`;
    // case: the moves finished, only the clean up was cut off
    if (journal.phase === "moved") {
      await finishMerge(journal);
      return [label];
    }
    // case: cut off in the middle, every move that happened goes back
    await undoMoves(Array.isArray(journal.moves) ? journal.moves : []);
    await fs.rm(mergeJournalFile(), { force: true });
    return [label];
  }

  // section: one server

  // folders under the instance that look like a mod and are not ours
  async function listHandInstalled(instanceDir, owned) {
    const found = [];
    for (const rootName of LINK_ROOTS) {
      let groups = [];
      try {
        groups = await fs.readdir(path.join(instanceDir, rootName), { withFileTypes: true });
      } catch (err) {
        if (err.code === "ENOENT" || err.code === "ENOTDIR") continue;
        throw err;
      }
      for (const group of groups) {
        if (!group.isDirectory()) continue;
        let items = [];
        try {
          items = await fs.readdir(path.join(instanceDir, rootName, group.name), { withFileTypes: true });
        } catch {
          continue;
        }
        for (const item of items) {
          const rel = `${rootName}/${group.name}/${item.name}`;
          // case: a real folder that no library mod made, a link is never listed
          if (item.isDirectory() && !item.isSymbolicLink() && !owned.has(rel)) found.push({ rel, root: rootName, group: group.name, name: item.name });
        }
      }
    }
    return found;
  }

  // what is on for one server, and what was put there by hand
  async function serverState({ instanceName, instanceDir }) {
    const bad = await checkInstance(instanceDir);
    if (bad) return bad;
    const state = await readState(instanceName);
    const enabled = Object.entries(state.enabled).map(([modId, entry]) => ({ modId, version: entry.version, since: entry.since }));
    const pending = await readPending(instanceName);
    // a folder that waits for a restart is listed as waiting, not as hand-installed
    const owned = new Map([...ownedPaths(state), ...pending.flatMap((entry) => entry.rels.map((rel) => [rel, entry.modId]))]);
    const handInstalled = await listHandInstalled(instanceDir, owned);
    return { ok: true, enabled, handInstalled, pending, changedAt: state.changedAt };
  }

  // checks hand-installed folders and moves them into the library as one version, then links each back
  // shared by adopt and applyPending, answers code "locked" when a file inside is in use
  // folders is a list of [root, group, name], all of them move or none
  async function moveIn({ instanceName, instanceDir, folders, id, version }) {
    const rels = folders.map((parts) => parts.join("/"));
    const state = await readState(instanceName);
    const owned = ownedPaths(state);
    for (const [index, parts] of folders.entries()) {
      const stat = await lstatOrNull(path.join(instanceDir, ...parts));
      // case: nothing there, a link, or already ours
      if (!stat || !stat.isDirectory() || stat.isSymbolicLink() || owned.has(rels[index])) return fail("not-hand-installed", `${rels[index]} is not a hand-installed folder.`);
    }
    // case: the library has this mod already, most likely the same one moved before
    if (await lstatOrNull(modDir(id))) {
      return fail("exists", `The library already has a mod called ${id}. If it is the same mod, a library admin can assign it to this server instead. Otherwise pick another name.`);
    }
    // case: this server already runs a mod of this id
    if (state.enabled[id]) return fail("exists", `${id} is on for this server already, pick another name.`);

    await ensureLibrary();
    // what the failure paths remove, the version folder and the mod folder this call made
    const cleanUp = async () => {
      await fs.rm(versionDir(id, version), { recursive: true, force: true });
      await fs.rm(modDir(id), { recursive: true, force: true });
    };
    // the folders in the library, where each came from and where it sits now
    const places = folders.map((parts) => ({
      target: path.join(instanceDir, ...parts),
      moved: path.join(versionDir(id, version), ...parts),
    }));
    // puts the folders moved so far back where they were, a link already made goes first
    const putBack = async (count, linked) => {
      for (const place of places.slice(0, count).reverse()) {
        if (linked.includes(place)) await removeLink(place.target);
        await fs.rename(place.moved, place.target);
      }
    };
    for (const [index, place] of places.entries()) {
      try {
        await fs.mkdir(path.dirname(place.moved), { recursive: true });
        await fs.rename(place.target, place.moved);
      } catch (err) {
        await putBack(index, []);
        await cleanUp();
        // case: a file inside is in use, most likely by the running server
        if (LOCK_CODES.includes(err.code)) return fail("locked", `A file in ${rels[index]} is in use, most likely by the running server (${err.code}).`);
        return fail("failed", `The folder could not be moved into the library: ${err.message}`);
      }
    }
    const linked = [];
    for (const [index, place] of places.entries()) {
      try {
        await fs.symlink(place.moved, place.target, "junction");
        linked.push(place);
      } catch (err) {
        // case: a link failed, every folder goes back where it was
        await putBack(places.length, linked);
        await cleanUp();
        return fail("failed", `The folders were put back, the link for ${rels[index]} could not be made: ${err.message}`);
      }
    }
    const metaFile = path.join(modDir(id), "mod.json");
    if (!(await lstatOrNull(metaFile))) await writeJsonAtomic(metaFile, { name: folders[0][2], created: now() });
    state.enabled[id] = { version, links: rels, copies: [], dirs: [], since: now() };
    state.changedAt = now();
    await writeState(instanceName, state);
    return { ok: true, modId: id, version };
  }

  // moves hand-installed folders into the library as one mod and links them back, so they keep working
  // rels may hold several folders, such as one under Mods and one under CoreMods, they become one version
  // a move that the running server blocks is staged and runs at the next restart
  async function adopt({ instanceName, instanceDir, rel, rels, modId, version = DEFAULT_ADOPT_VERSION }) {
    const bad = (await checkInstance(instanceDir)) || checkIds(typeof modId === "string" ? modId : "x", version);
    if (bad) return bad;
    const wanted = rels === undefined ? [rel] : rels;
    const folders = Array.isArray(wanted) ? wanted.map(splitModRel) : [];
    // case: no folder, too many, or a path that is not of the form <root>/<group>/<name>
    if (folders.length === 0 || folders.length > MAX_ADOPT_FOLDERS || folders.some((parts) => !parts)) {
      return fail("bad-path", `A hand-installed mod is a folder like ${LINK_ROOTS[0]}/<group>/<name>, up to ${MAX_ADOPT_FOLDERS} of them.`);
    }
    const paths = folders.map((parts) => parts.join("/"));
    // case: the same folder twice
    if (new Set(paths.map((p) => p.toLowerCase())).size !== paths.length) return fail("bad-path", "A folder is listed twice.");
    const id = modId === undefined ? idFromFolderName(folders[0][2]) : modId;
    if (typeof id !== "string" || !ID_RE.test(id)) return fail("bad-id", "The mod id is not valid.");
    return exclusive(async () => {
      const waiting = await readPending(instanceName);
      // case: a folder waits for a restart already
      const staged = paths.find((p) => waiting.some((entry) => entry.rels.includes(p)));
      if (staged) return fail("staged", `${staged} is waiting for the next restart already.`);
      // case: another waiting move has this name
      if (waiting.some((entry) => entry.modId === id)) return fail("exists", `${id} is the name of a move that waits for the next restart, pick another name.`);
      const result = await moveIn({ instanceName, instanceDir, folders, id, version });
      // case: moved, or refused for a reason that waiting does not fix
      if (result.code !== "locked") return result;
      // case: a folder is in use, the whole move runs at the next restart
      waiting.push({ rels: paths, modId: id, version, at: now(), lastError: null });
      await writePending(instanceName, waiting);
      return { ok: true, staged: true, modId: id, version };
    });
  }

  // runs the moves that wait on one server, one that is still locked keeps waiting with the reason
  async function applyPending({ instanceName, instanceDir }) {
    const bad = await checkInstance(instanceDir);
    if (bad) return bad;
    return exclusive(async () => {
      const entries = await readPending(instanceName);
      const done = [];
      const waiting = [];
      for (const entry of entries) {
        const folders = entry.rels.map(splitModRel);
        // case: a saved path is not valid, it cannot move
        if (folders.some((parts) => !parts)) {
          waiting.push({ ...entry, lastError: `${entry.rels.join(", ")} is not a valid folder path.` });
          continue;
        }
        let result;
        try {
          result = await moveIn({ instanceName, instanceDir, folders, id: entry.modId, version: entry.version });
        } catch (err) {
          result = fail("failed", err.message);
        }
        // case: moved into the library
        if (result.ok) done.push({ rels: entry.rels, modId: entry.modId });
        // case: still locked or refused now, it waits and shows why
        else waiting.push({ ...entry, lastError: result.error });
      }
      if (entries.length > 0) await writePending(instanceName, waiting);
      return { ok: true, done, waiting };
    });
  }

  // the instance names that have a move waiting, for the run at agent start
  async function pendingInstances() {
    let names;
    try {
      names = await fs.readdir(stateDir);
    } catch (err) {
      if (err.code === "ENOENT") return [];
      throw err;
    }
    return names.filter((name) => name.endsWith(".pending.json")).map((name) => name.slice(0, -".pending.json".length));
  }

  // takes one waiting move off the list, the folder stays where it is
  async function cancelPending({ instanceName, rel }) {
    return exclusive(async () => {
      const entries = await readPending(instanceName);
      const entry = entries.find((item) => item.rels.includes(rel));
      // case: nothing waits for this folder
      if (!entry) return fail("not-staged", `${rel} is not waiting for a restart.`);
      await writePending(instanceName, entries.filter((item) => item !== entry));
      return { ok: true, modId: entry.modId };
    });
  }

  // section: crash recovery

  // undoes a switch-on or a merge that a crash cut off, run once when the agent starts
  async function recover() {
    let names = [];
    try {
      names = await fs.readdir(stateDir);
    } catch (err) {
      if (err.code === "ENOENT") return [];
      throw err;
    }
    const undone = await recoverMerge();
    for (const name of names.filter((n) => n.endsWith(".journal.json"))) {
      const instanceName = name.slice(0, -".journal.json".length);
      const journal = await readJson(path.join(stateDir, name), null);
      const state = await readState(instanceName);
      const instanceDir = path.join(root, instanceName);
      // case: the switch finished and only the journal was left
      if (journal && !state.enabled[journal.modId]) {
        for (const rel of [...journal.planned].reverse()) {
          const target = path.join(instanceDir, ...rel.split("/"));
          if (await isLibraryLink(target)) await removeLink(target);
          else {
            const stat = await lstatOrNull(target);
            if (stat && stat.isFile()) await fs.unlink(target);
          }
        }
        undone.push(`${instanceName}/${journal.modId}`);
      }
      await fs.rm(path.join(stateDir, name), { force: true });
    }
    return undone;
  }

  // section: downloading a version

  // lists the files of one version for a zip and holds the version until release() is called
  // answers { ok, files: [{ name, abs }], release }, name is the path inside the zip
  async function openDownload({ modId, version }) {
    const bad = checkIds(modId, version);
    if (bad) return bad;
    if (version === undefined) return fail("bad-id", "The version is not valid.");
    // the hold comes first, so a delete cannot slip in between the look and the read
    const key = `${modId}/${version}`;
    downloading.set(key, (downloading.get(key) || 0) + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const left = (downloading.get(key) || 1) - 1;
      if (left > 0) downloading.set(key, left);
      else downloading.delete(key);
    };
    try {
      const dir = versionDir(modId, version);
      const stat = await lstatOrNull(dir);
      if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) {
        release();
        return fail("no-version", "That version is not in the library.");
      }
      const files = [];
      // reads one folder level, rel is the path inside the version
      async function walk(rel) {
        const entries = await fs.readdir(path.join(dir, ...(rel === "" ? [] : rel.split("/"))), { withFileTypes: true });
        for (const entry of entries) {
          const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
          // case: a link, never followed
          if (entry.isSymbolicLink()) throw new Error(`The version holds a link at ${childRel}.`);
          // case: a folder, look inside
          if (entry.isDirectory()) await walk(childRel);
          // case: a plain file
          else if (entry.isFile()) files.push({ name: childRel, abs: path.join(dir, ...childRel.split("/")) });
          else throw new Error(`The version holds something that is not a file or folder at ${childRel}.`);
        }
      }
      await walk("");
      // case: nothing to put in a zip
      if (files.length === 0) {
        release();
        return fail("empty-version", "That version holds no file.");
      }
      return { ok: true, files, release };
    } catch (err) {
      release();
      return fail("bad-version", err.message);
    }
  }

  return { enable, disable, listLibrary, deleteFromLibrary, serverState, adopt, applyPending, cancelPending, pendingInstances, renameMod, mergeMods, moveFolder, recover, openDownload };
}

module.exports = {
  LIBRARY_DIR_NAME,
  idFromFolderName,
  LINK_ROOTS,
  ID_RE,
  createModEngine,
};
