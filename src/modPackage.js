// reads what an unpacked mod archive holds, guesses where each mod folder
// belongs in a dcs server folder, and moves the confirmed parts into one
// library version, runs inside the windows mission agent
// see docs/Why.md#why-does-the-agent-guess-where-a-mod-archive-belongs

const fs = require("node:fs/promises");
const path = require("node:path");

// section: constants

// top-level folders of a server folder that already give a package its structure
const STRUCTURE_ROOTS = ["mods", "coremods", "liveries", "scripts"];
// folders a mod may never write into, same list as the engine's
const FORBIDDEN_ROOTS = ["config", "logs", "_mod-library"];
// the default group for a mod folder when the archive gives no structure and nothing hints at another
const DEFAULT_GROUP = "tech";
// how much of an entry.lua is read to guess the group
const ENTRY_READ_BYTES = 256 * 1024;
// how many wrapper folders are stripped at most, a loop guard
const MAX_WRAPPERS = 5;
// how deep and how many folders the search for mods inside a structure folder goes
const MAX_FIND_DEPTH = 4;
const MAX_FOUND = 50;

// section: small helpers

// the entries of a folder, folders first, never following links
async function listDir(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  return entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
}

// true when a folder name is safe to join into a path
function isSafeSegment(segment) {
  return typeof segment === "string" && segment !== "" && segment !== "." && segment !== ".." && !/[\\/:*?"<>|\0]/.test(segment);
}

// the group a mod folder most likely belongs in, read from its entry.lua
// answers { group, reason }, an aircraft calls make_flyable, anything else is tech
async function guessGroup(dir) {
  const names = await fs.readdir(dir);
  const entry = names.find((n) => n.toLowerCase() === "entry.lua");
  if (!entry) return { group: DEFAULT_GROUP, reason: "" };
  const handle = await fs.open(path.join(dir, entry), "r");
  try {
    const buffer = Buffer.alloc(ENTRY_READ_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, ENTRY_READ_BYTES, 0);
    // case: the plugin makes a flyable aircraft
    if (/\bmake_flyable\s*\(/.test(buffer.subarray(0, bytesRead).toString("utf8"))) return { group: "aircraft", reason: "entry.lua calls make_flyable" };
  } finally {
    await handle.close();
  }
  return { group: DEFAULT_GROUP, reason: "" };
}

// the kind of mod folder a directory is, from the marker file inside it
async function markerKind(dir) {
  const names = (await fs.readdir(dir)).map((n) => n.toLowerCase());
  if (names.includes("entry.lua")) return "mod";
  if (names.includes("description.lua")) return "livery";
  return null;
}

// walks a folder and returns its links, a package holding one is refused
async function findLinks(dir, base = dir) {
  const found = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) found.push(path.relative(base, full).split(path.sep).join("/"));
    else if (entry.isDirectory()) found.push(...(await findLinks(full, base)));
  }
  return found;
}

// the mod and livery folders below a folder of the package, as paths from the part's root
// the walk stops at a marked folder and at a depth and count limit, so a huge package stays cheap
async function findModFolders(root, rel, depth = 0, found = []) {
  if (depth > MAX_FIND_DEPTH || found.length >= MAX_FOUND) return found;
  const dir = path.join(root, ...rel.split("/"));
  for (const entry of await listDir(dir)) {
    if (!entry.isDirectory() || found.length >= MAX_FOUND) continue;
    const childRel = `${rel}/${entry.name}`;
    const kind = await markerKind(path.join(root, ...childRel.split("/")));
    // case: a marked folder is a mod or a livery, nothing below it is searched
    if (kind) found.push({ path: childRel, kind, name: entry.name });
    else await findModFolders(root, childRel, depth + 1, found);
  }
  return found;
}

// section: analysing one unpacked part

// works out the layout of one unpacked archive
// fallbackName names the mod folder when the archive holds the mod's files flat
// the answer lists items with a source (under rootRel) and a guessed destination
async function analysePart(partDir, { fallbackName = "Mod" } = {}) {
  const links = await findLinks(partDir);
  // case: the archive holds a link, nothing is read further
  if (links.length) return { ok: false, error: `The archive holds a link at ${links[0]}, which is not accepted.` };

  // strip wrapper folders: one folder, no marker of its own, not a known structure root
  let rootRel = "";
  const wrappers = [];
  for (let i = 0; i < MAX_WRAPPERS; i += 1) {
    const here = path.join(partDir, ...(rootRel ? rootRel.split("/") : []));
    const entries = await listDir(here);
    const only = entries.length === 1 && entries[0].isDirectory() ? entries[0] : null;
    if (!only || STRUCTURE_ROOTS.includes(only.name.toLowerCase())) break;
    // a folder that is itself a mod folder is no wrapper
    if (await markerKind(path.join(here, only.name))) break;
    wrappers.push(only.name);
    rootRel = rootRel ? `${rootRel}/${only.name}` : only.name;
  }

  const root = path.join(partDir, ...(rootRel ? rootRel.split("/") : []));
  const top = await listDir(root);
  const items = [];
  const loose = [];
  const forbidden = [];
  const topNames = top.map((e) => e.name.toLowerCase());

  // case: the package brings its own structure, kept as it is
  if (STRUCTURE_ROOTS.some((name) => topNames.includes(name))) {
    for (const entry of top) {
      const lower = entry.name.toLowerCase();
      if (FORBIDDEN_ROOTS.includes(lower)) forbidden.push(entry.name);
      else if (entry.isDirectory()) {
        const contains = lower === "scripts" ? [] : await findModFolders(root, entry.name);
        items.push({ kind: "structure", source: entry.name, destination: entry.name, guessed: false, contains });
      }
      else loose.push({ source: entry.name });
    }
    return { ok: true, rootRel, wrappers, items, loose, forbidden };
  }

  // case: the root is itself the mod folder, its files lie flat in the archive
  const rootKind = await markerKind(root);
  if (rootKind) {
    const folder = fallbackName;
    const hint = rootKind === "mod" ? await guessGroup(root) : { group: DEFAULT_GROUP, reason: "" };
    items.push({ kind: rootKind, source: "", destination: destinationFor(rootKind, folder, hint.group), guessed: true, name: folder, reason: hint.reason });
    return { ok: true, rootRel, wrappers, items, loose, forbidden };
  }

  // case: folders with a marker are mod folders, the rest cannot be placed
  for (const entry of top) {
    const lower = entry.name.toLowerCase();
    if (FORBIDDEN_ROOTS.includes(lower)) {
      forbidden.push(entry.name);
      continue;
    }
    const kind = entry.isDirectory() ? await markerKind(path.join(root, entry.name)) : null;
    if (kind) {
      const hint = kind === "mod" ? await guessGroup(path.join(root, entry.name)) : { group: DEFAULT_GROUP, reason: "" };
      items.push({ kind, source: entry.name, destination: destinationFor(kind, entry.name, hint.group), guessed: true, name: entry.name, reason: hint.reason });
    }
    else loose.push({ source: entry.name });
  }
  return { ok: true, rootRel, wrappers, items, loose, forbidden };
}

// the guessed destination of a mod folder or a livery folder
// a livery needs its unit, which no archive says, so it is left for the user
function destinationFor(kind, folderName, group = DEFAULT_GROUP) {
  if (kind === "livery") return `Liveries/<unit>/${folderName}`;
  return `Mods/${group}/${folderName}`;
}

// section: checking what the user chose

// checks one destination typed on the review page, returns an error text or null
function validateDestination(destination) {
  if (typeof destination !== "string" || destination.trim() === "") return "A destination is needed.";
  const parts = destination.split("/");
  // the guess leaves a placeholder where it cannot know, such as a livery's unit
  if (parts.some((p) => p.startsWith("<"))) return "The destination still has a placeholder, such as the livery's unit.";
  if (!parts.every(isSafeSegment)) return "The destination holds a part that is not a plain folder name.";
  if (FORBIDDEN_ROOTS.includes(parts[0].toLowerCase())) return `A mod may not be placed in ${parts[0]}.`;
  return null;
}

// section: moving parts into one version

// lists every file a move would create, to find two parts that bring the same one
async function filesUnder(dir, base = dir) {
  const out = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await filesUnder(full, base)));
    else out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out;
}

// plans the move of confirmed parts into a version folder, nothing is moved yet
// parts are { dir, rootRel, items: [{ source, destination }] }
// the answer holds the moves, or an error naming the first file two parts share
async function planCommit(parts) {
  const moves = [];
  const seen = new Map();
  for (const [index, part] of parts.entries()) {
    const root = path.join(part.dir, ...(part.rootRel ? part.rootRel.split("/") : []));
    for (const item of part.items) {
      const problem = validateDestination(item.destination);
      if (problem) return { ok: false, error: `${item.source || "(the archive)"}: ${problem}` };
      const from = item.source ? path.join(root, ...item.source.split("/")) : root;
      const stat = await fs.lstat(from);
      const files = stat.isDirectory() ? await filesUnder(from) : [""];
      for (const file of files) {
        const target = [item.destination, file].filter(Boolean).join("/").toLowerCase();
        // case: two parts, or two items, bring the same file
        if (seen.has(target)) {
          return { ok: false, error: `${[item.destination, file].filter(Boolean).join("/")} comes from two archives or two folders, it is refused.` };
        }
        seen.set(target, index);
      }
      moves.push({ from, to: item.destination });
    }
  }
  return { ok: true, moves };
}

// moves a folder or file to a destination under the version folder, merging into folders that exist
async function moveInto(from, versionDir, destination) {
  const to = path.join(versionDir, ...destination.split("/"));
  await fs.mkdir(path.dirname(to), { recursive: true });
  const stat = await fs.lstat(from);
  // case: a file goes in as it is
  if (!stat.isDirectory()) {
    await fs.rename(from, to);
    return;
  }
  // case: the folder is new here, one rename
  const existing = await fs.lstat(to).catch(() => null);
  if (!existing) {
    await fs.rename(from, to);
    return;
  }
  // case: the folder exists, from an earlier part, merge entry by entry
  for (const entry of await fs.readdir(from)) {
    await moveInto(path.join(from, entry), versionDir, `${destination}/${entry}`);
  }
}

// moves the planned parts into the version folder, all or nothing
// a failure removes the half made version, so the library never holds part of a mod
async function commitParts(plan, versionDir) {
  try {
    await fs.mkdir(versionDir, { recursive: true });
    for (const move of plan.moves) await moveInto(move.from, versionDir, move.to);
    return { ok: true };
  } catch (err) {
    await fs.rm(versionDir, { recursive: true, force: true });
    return { ok: false, error: `The mod could not be put into the library: ${err.message}` };
  }
}

module.exports = {
  STRUCTURE_ROOTS,
  FORBIDDEN_ROOTS,
  DEFAULT_GROUP,
  analysePart,
  validateDestination,
  planCommit,
  commitParts,
};
