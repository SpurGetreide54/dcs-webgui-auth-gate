const test = require("node:test");
const { mock } = require("node:test");
const fsp = require("node:fs/promises");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createModEngine } = require("../src/modEngine");

// a fresh saved games root with one instance and an engine on it
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mod-engine-"));
  const instanceDir = path.join(root, "Srv");
  fs.mkdirSync(path.join(instanceDir, "Config"), { recursive: true });
  let clock = 1000;
  const engine = createModEngine({ savedGamesRoot: root, now: () => (clock += 1) });
  const args = (extra = {}) => ({ instanceName: "Srv", instanceDir, ...extra });
  return { root, instanceDir, engine, args };
}

// writes files into a library version, paths relative to the version folder
function addVersion(root, modId, version, files) {
  const base = path.join(root, "_mod-library", modId, "versions", version);
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(base, ...rel.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return base;
}

const exists = (p) => fs.existsSync(p);
const isLink = (p) => fs.lstatSync(p).isSymbolicLink();

test("a mod's own folder becomes a link and other files are copied", async () => {
  const { root, instanceDir, engine, args } = setup();
  addVersion(root, "alpha", "1", {
    "Mods/tech/Alpha/entry.lua": "a",
    "Mods/tech/Alpha/sub/more.lua": "b",
    "Liveries/F-16C/AlphaSkin/description.lua": "c",
    "Scripts/Hooks/alpha-hook.lua": "d",
  });
  const result = await engine.enable(args({ modId: "alpha", version: "1" }));
  assert.equal(result.ok, true);
  assert.equal(result.links, 2);
  assert.equal(result.copies, 1);
  assert.equal(isLink(path.join(instanceDir, "Mods", "tech", "Alpha")), true);
  assert.equal(isLink(path.join(instanceDir, "Mods")), false, "the parents are real folders");
  assert.equal(isLink(path.join(instanceDir, "Liveries", "F-16C", "AlphaSkin")), true);
  assert.equal(fs.readFileSync(path.join(instanceDir, "Mods", "tech", "Alpha", "entry.lua"), "utf8"), "a");
  const copy = path.join(instanceDir, "Scripts", "Hooks", "alpha-hook.lua");
  assert.equal(fs.readFileSync(copy, "utf8"), "d");
  assert.equal(isLink(copy), false);
});

test("switching off removes the links and copies and the folders it made, nothing else", async () => {
  const { root, instanceDir, engine, args } = setup();
  addVersion(root, "alpha", "1", { "Mods/tech/Alpha/entry.lua": "a", "Scripts/Hooks/alpha-hook.lua": "d" });
  fs.mkdirSync(path.join(instanceDir, "Scripts"));
  fs.writeFileSync(path.join(instanceDir, "Scripts", "mine.lua"), "mine");
  await engine.enable(args({ modId: "alpha", version: "1" }));
  const off = await engine.disable(args({ modId: "alpha" }));
  assert.equal(off.ok, true);
  assert.equal(exists(path.join(instanceDir, "Mods")), false, "the folder it made is gone");
  assert.equal(exists(path.join(instanceDir, "Scripts", "Hooks")), false);
  assert.equal(fs.readFileSync(path.join(instanceDir, "Scripts", "mine.lua"), "utf8"), "mine");
  assert.equal(exists(path.join(root, "_mod-library", "alpha", "versions", "1", "Mods", "tech", "Alpha", "entry.lua")), true, "the library copy stays");
  assert.equal((await engine.serverState(args())).enabled.length, 0);
});

test("a link that was replaced by a real folder is left alone on switch off", async () => {
  const { root, instanceDir, engine, args } = setup();
  addVersion(root, "alpha", "1", { "Mods/tech/Alpha/entry.lua": "a" });
  await engine.enable(args({ modId: "alpha", version: "1" }));
  const link = path.join(instanceDir, "Mods", "tech", "Alpha");
  fs.unlinkSync(link);
  fs.mkdirSync(link);
  fs.writeFileSync(path.join(link, "mine.txt"), "x");
  const off = await engine.disable(args({ modId: "alpha" }));
  assert.deepEqual(off.left, ["Mods/tech/Alpha"]);
  assert.equal(exists(path.join(link, "mine.txt")), true);
});

test("existing files are never overwritten and nothing is written when one is in the way", async () => {
  const { root, instanceDir, engine, args } = setup();
  addVersion(root, "alpha", "1", { "Mods/tech/Alpha/entry.lua": "a", "Scripts/Hooks/alpha-hook.lua": "d" });
  fs.mkdirSync(path.join(instanceDir, "Scripts", "Hooks"), { recursive: true });
  fs.writeFileSync(path.join(instanceDir, "Scripts", "Hooks", "alpha-hook.lua"), "mine");
  const result = await engine.enable(args({ modId: "alpha", version: "1" }));
  assert.equal(result.ok, false);
  assert.equal(result.code, "conflict");
  assert.equal(exists(path.join(instanceDir, "Mods")), false, "nothing was made");
  assert.equal(fs.readFileSync(path.join(instanceDir, "Scripts", "Hooks", "alpha-hook.lua"), "utf8"), "mine");
});

test("two mods that need the same folder: the second is refused and names the first", async () => {
  const { root, engine, args } = setup();
  addVersion(root, "alpha", "1", { "Mods/tech/Shared/a.lua": "a" });
  addVersion(root, "beta", "1", { "Mods/tech/Shared/b.lua": "b" });
  assert.equal((await engine.enable(args({ modId: "alpha", version: "1" }))).ok, true);
  const second = await engine.enable(args({ modId: "beta", version: "1" }));
  assert.equal(second.code, "conflict");
  assert.match(second.error, /already used by the mod alpha/);
});

test("nothing is written through a link inside the server folder", async () => {
  const { root, instanceDir, engine, args } = setup();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "mod-outside-"));
  fs.symlinkSync(outside, path.join(instanceDir, "Scripts"), "junction");
  addVersion(root, "alpha", "1", { "Scripts/Hooks/alpha-hook.lua": "d" });
  const result = await engine.enable(args({ modId: "alpha", version: "1" }));
  assert.equal(result.code, "conflict");
  assert.match(result.error, /is a link/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("a mod may not write into Config, Logs or the library", async () => {
  const { root, engine, args } = setup();
  for (const folder of ["Config", "config", "Logs", "_mod-library"]) {
    addVersion(root, `m-${folder.replace("_", "x")}`, "1", { [`${folder}/x.lua`]: "x" });
    const result = await engine.enable(args({ modId: `m-${folder.replace("_", "x")}`, version: "1" }));
    assert.equal(result.code, "bad-version", folder);
    assert.match(result.error, /may not do/);
  }
});

test("a version that holds a link, or nothing, is refused", async () => {
  const { root, engine, args } = setup();
  const base = addVersion(root, "linky", "1", { "Mods/tech/Linky/a.lua": "a" });
  fs.symlinkSync(os.tmpdir(), path.join(base, "Mods", "tech", "Evil"));
  assert.equal((await engine.enable(args({ modId: "linky", version: "1" }))).code, "bad-version");
  fs.mkdirSync(path.join(root, "_mod-library", "empty", "versions", "1"), { recursive: true });
  assert.equal((await engine.enable(args({ modId: "empty", version: "1" }))).code, "empty-version");
  assert.equal((await engine.enable(args({ modId: "ghost", version: "1" }))).code, "no-version");
});

test("a request with a bad id is refused before any path is built", async () => {
  const { engine, args } = setup();
  for (const modId of ["../x", "a/b", "", ".hidden", "_state", "a\\b"]) {
    assert.equal((await engine.enable(args({ modId, version: "1" }))).code, "bad-id", modId);
  }
  assert.equal((await engine.enable(args({ modId: "ok", version: "../1" }))).code, "bad-id");
});

test("another version switches the old one off and the new one on", async () => {
  const { root, instanceDir, engine, args } = setup();
  addVersion(root, "alpha", "1", { "Mods/tech/Alpha/v.lua": "one" });
  addVersion(root, "alpha", "2", { "Mods/tech/Alpha/v.lua": "two" });
  await engine.enable(args({ modId: "alpha", version: "1" }));
  const result = await engine.enable(args({ modId: "alpha", version: "2" }));
  assert.equal(result.ok, true);
  assert.equal(fs.readFileSync(path.join(instanceDir, "Mods", "tech", "Alpha", "v.lua"), "utf8"), "two");
  assert.equal((await engine.enable(args({ modId: "alpha", version: "2" }))).unchanged, true);
  const state = await engine.serverState(args());
  assert.deepEqual(state.enabled.map((e) => [e.modId, e.version]), [["alpha", "2"]]);
});

test("a failing switch to a new version puts the old one back", async () => {
  const { root, instanceDir, engine, args } = setup();
  addVersion(root, "alpha", "1", { "Mods/tech/Alpha/v.lua": "one" });
  addVersion(root, "alpha", "2", { "Mods/tech/Alpha/v.lua": "two", "Config/bad.lua": "x" });
  await engine.enable(args({ modId: "alpha", version: "1" }));
  const result = await engine.enable(args({ modId: "alpha", version: "2" }));
  assert.equal(result.ok, false);
  assert.match(result.error, /old version is on again/);
  assert.equal(fs.readFileSync(path.join(instanceDir, "Mods", "tech", "Alpha", "v.lua"), "utf8"), "one");
});

test("a copy that fails halfway is undone", async () => {
  const { root, instanceDir, engine, args } = setup();
  addVersion(root, "alpha", "1", { "Scripts/a.lua": "a", "Scripts/b.lua": "b" });
  const real = fs.promises.copyFile;
  let calls = 0;
  fs.promises.copyFile = async (...a) => {
    calls += 1;
    if (calls === 2) throw new Error("disk full");
    return real(...a);
  };
  let result;
  try {
    result = await engine.enable(args({ modId: "alpha", version: "1" }));
  } finally {
    fs.promises.copyFile = real;
  }
  assert.equal(result.code, "failed");
  assert.match(result.error, /undone/);
  assert.equal(exists(path.join(instanceDir, "Scripts")), false);
  assert.equal((await engine.serverState(args())).enabled.length, 0);
});

test("a second change at the same moment is refused", async () => {
  const { root, engine, args } = setup();
  addVersion(root, "alpha", "1", { "Mods/tech/Alpha/a.lua": "a" });
  addVersion(root, "beta", "1", { "Mods/tech/Beta/a.lua": "a" });
  const [one, two] = await Promise.all([
    engine.enable(args({ modId: "alpha", version: "1" })),
    engine.enable(args({ modId: "beta", version: "1" })),
  ]);
  // each call awaits a folder check before it takes the guard, so either one can win
  const results = [one, two];
  assert.equal(results.filter((r) => r.ok === true).length, 1);
  assert.deepEqual(results.filter((r) => r.ok !== true).map((r) => r.code), ["busy"]);
});

test("hand-installed folders are listed, ours and links are not", async () => {
  const { root, instanceDir, engine, args } = setup();
  fs.mkdirSync(path.join(instanceDir, "Mods", "tech", "ByHand"), { recursive: true });
  fs.mkdirSync(path.join(instanceDir, "CoreMods", "aircraft", "Core1"), { recursive: true });
  fs.mkdirSync(path.join(instanceDir, "Liveries", "F-16C", "Skin1"), { recursive: true });
  fs.writeFileSync(path.join(instanceDir, "Mods", "tech", "loose.txt"), "x");
  addVersion(root, "alpha", "1", { "Mods/tech/Alpha/a.lua": "a" });
  await engine.enable(args({ modId: "alpha", version: "1" }));
  const state = await engine.serverState(args());
  assert.deepEqual(state.handInstalled.map((h) => h.rel).sort(), ["CoreMods/aircraft/Core1", "Liveries/F-16C/Skin1", "Mods/tech/ByHand"]);
});

test("adopting moves a hand-installed folder into the library and links it back", async () => {
  const { root, instanceDir, engine, args } = setup();
  const folder = path.join(instanceDir, "Mods", "tech", "By Hand");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "entry.lua"), "hand");
  const result = await engine.adopt(args({ rel: "Mods/tech/By Hand" }));
  assert.deepEqual([result.ok, result.modId, result.version], [true, "By_Hand", "1"]);
  assert.equal(isLink(folder), true);
  assert.equal(fs.readFileSync(path.join(folder, "entry.lua"), "utf8"), "hand");
  const library = await engine.listLibrary();
  assert.deepEqual(library.mods.map((m) => [m.id, m.name, m.versions.map((v) => [v.id, v.enabledOn])]), [["By_Hand", "By Hand", [["1", ["Srv"]]]]]);
  assert.deepEqual((await engine.serverState(args())).handInstalled, []);
  // it can be switched off and on like any other mod
  assert.equal((await engine.disable(args({ modId: "By_Hand" }))).ok, true);
  assert.equal(exists(folder), false);
  assert.equal((await engine.enable(args({ modId: "By_Hand", version: "1" }))).ok, true);
  assert.equal(fs.readFileSync(path.join(folder, "entry.lua"), "utf8"), "hand");
});

test("adopting refuses a bad path, a link, our own mod and an id that is taken", async () => {
  const { root, instanceDir, engine, args } = setup();
  for (const rel of ["Mods/tech", "Scripts/a/b", "Mods/../x/y", "Mods/tech/../../Config", "../Mods/a/b", undefined]) {
    assert.equal((await engine.adopt(args({ rel }))).code, "bad-path", String(rel));
  }
  assert.equal((await engine.adopt(args({ rel: "Mods/tech/Missing" }))).code, "not-hand-installed");
  addVersion(root, "alpha", "1", { "Mods/tech/Alpha/a.lua": "a" });
  await engine.enable(args({ modId: "alpha", version: "1" }));
  assert.equal((await engine.adopt(args({ rel: "Mods/tech/Alpha" }))).code, "not-hand-installed");
  fs.mkdirSync(path.join(instanceDir, "Mods", "tech", "alpha"), { recursive: true });
  const taken = await engine.adopt(args({ rel: "Mods/tech/alpha" }));
  assert.equal(taken.code, "exists");
  assert.match(taken.error, /already has a mod called alpha/);
  assert.equal(exists(path.join(instanceDir, "Mods", "tech", "alpha")), true, "the folder is still there");
  assert.equal(exists(path.join(root, "_mod-library", "alpha", "versions", "1")), true, "the other mod is untouched");
});

// makes the rename of one folder fail like windows does for a folder that holds an open file
// returns an object whose locked flag turns the failure on and off, and a restore function
function lockFolder(folder, code = "EPERM") {
  const original = fsp.rename;
  const lock = { locked: true };
  mock.method(fsp, "rename", async (from, to) => {
    if (lock.locked && path.resolve(from) === path.resolve(folder)) {
      throw Object.assign(new Error(`${code}: operation not permitted, rename '${from}' -> '${to}'`), { code });
    }
    return original(from, to);
  });
  lock.restore = () => fsp.rename.mock.restore();
  return lock;
}

// a hand-installed folder with one file
function handFolder(instanceDir, rel) {
  const folder = path.join(instanceDir, ...rel.split("/"));
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "entry.lua"), "hand");
  return folder;
}

test("a folder that the server holds open is staged, not moved, and nothing is left behind", async () => {
  for (const code of ["EPERM", "EBUSY", "EACCES"]) {
    const { root, instanceDir, engine, args } = setup();
    const folder = handFolder(instanceDir, "Mods/aircraft/BO105");
    const lock = lockFolder(folder, code);
    try {
      const result = await engine.adopt(args({ rel: "Mods/aircraft/BO105" }));
      assert.deepEqual([result.ok, result.staged, result.modId, result.version], [true, true, "BO105", "1"], code);
    } finally {
      lock.restore();
    }
    assert.equal(isLink(folder), false, "the folder is still a real folder");
    assert.equal(fs.readFileSync(path.join(folder, "entry.lua"), "utf8"), "hand");
    assert.equal(exists(path.join(root, "_mod-library", "BO105")), false, "no half-made library mod");
    const state = await engine.serverState(args());
    assert.deepEqual(state.pending.map((p) => [p.rels, p.modId, p.version, p.lastError]), [[["Mods/aircraft/BO105"], "BO105", "1", null]]);
    assert.deepEqual(state.handInstalled, [], "a waiting folder is not listed as hand-installed");
    assert.deepEqual(state.enabled, []);
  }
});

test("another rename error is a failure and stages nothing", async () => {
  const { instanceDir, engine, args } = setup();
  const folder = handFolder(instanceDir, "Mods/aircraft/BO105");
  const lock = lockFolder(folder, "EXDEV");
  try {
    const result = await engine.adopt(args({ rel: "Mods/aircraft/BO105" }));
    assert.equal(result.ok, false);
    assert.equal(result.code, "failed");
  } finally {
    lock.restore();
  }
  assert.deepEqual((await engine.serverState(args())).pending, []);
});

test("applying moves a waiting folder once the lock is gone, and again does nothing", async () => {
  const { root, instanceDir, engine, args } = setup();
  const folder = handFolder(instanceDir, "Mods/aircraft/BO105");
  const lock = lockFolder(folder);
  try {
    await engine.adopt(args({ rel: "Mods/aircraft/BO105" }));
    // case: the server still holds it
    const still = await engine.applyPending(args());
    assert.deepEqual([still.ok, still.done.length, still.waiting.length], [true, 0, 1]);
    assert.match(still.waiting[0].lastError, /in use, most likely by the running server/);
    assert.match((await engine.serverState(args())).pending[0].lastError, /in use/);
    // case: the server is gone
    lock.locked = false;
    const moved = await engine.applyPending(args());
    assert.deepEqual(moved.done, [{ rels: ["Mods/aircraft/BO105"], modId: "BO105" }]);
    assert.deepEqual(moved.waiting, []);
  } finally {
    lock.restore();
  }
  assert.equal(isLink(folder), true);
  assert.equal(fs.readFileSync(path.join(folder, "entry.lua"), "utf8"), "hand");
  const state = await engine.serverState(args());
  assert.deepEqual([state.pending, state.enabled.map((e) => e.modId)], [[], ["BO105"]]);
  assert.equal(exists(path.join(root, "_mod-library", "_state", "Srv.pending.json")), false, "the waiting list file is gone");
  const again = await engine.applyPending(args());
  assert.deepEqual([again.ok, again.done, again.waiting], [true, [], []]);
});

test("a waiting move that cannot run keeps its entry with the reason", async () => {
  const { root, instanceDir, engine, args } = setup();
  const folder = handFolder(instanceDir, "Mods/aircraft/BO105");
  const lock = lockFolder(folder);
  try {
    await engine.adopt(args({ rel: "Mods/aircraft/BO105" }));
    lock.locked = false;
    // case: the folder is gone by the time of the restart
    fs.rmSync(folder, { recursive: true, force: true });
    const gone = await engine.applyPending(args());
    assert.equal(gone.waiting.length, 1);
    assert.match(gone.waiting[0].lastError, /not a hand-installed folder/);
    // case: the library got a mod of that name meanwhile
    handFolder(instanceDir, "Mods/aircraft/BO105");
    fs.mkdirSync(path.join(root, "_mod-library", "BO105"), { recursive: true });
    const taken = await engine.applyPending(args());
    assert.match(taken.waiting[0].lastError, /already has a mod called BO105/);
    assert.equal(isLink(folder), false);
  } finally {
    lock.restore();
  }
});

test("staging refuses the same folder twice and a name that waits already", async () => {
  const { instanceDir, engine, args } = setup();
  const one = handFolder(instanceDir, "Mods/aircraft/BO105");
  handFolder(instanceDir, "CoreMods/aircraft/BO105");
  const lock = lockFolder(one);
  try {
    assert.equal((await engine.adopt(args({ rel: "Mods/aircraft/BO105" }))).staged, true);
    assert.equal((await engine.adopt(args({ rel: "Mods/aircraft/BO105" }))).code, "staged");
    const sameName = await engine.adopt(args({ rel: "CoreMods/aircraft/BO105" }));
    assert.equal(sameName.code, "exists");
    assert.match(sameName.error, /waits for the next restart/);
  } finally {
    lock.restore();
  }
  assert.equal((await engine.serverState(args())).pending.length, 1);
});

test("cancelling takes the move off the list and leaves the folder alone", async () => {
  const { instanceDir, engine, args } = setup();
  const folder = handFolder(instanceDir, "Mods/aircraft/BO105");
  const lock = lockFolder(folder);
  try {
    await engine.adopt(args({ rel: "Mods/aircraft/BO105" }));
  } finally {
    lock.restore();
  }
  assert.equal((await engine.cancelPending(args({ rel: "Mods/aircraft/Other" }))).code, "not-staged");
  const cancelled = await engine.cancelPending(args({ rel: "Mods/aircraft/BO105" }));
  assert.deepEqual([cancelled.ok, cancelled.modId], [true, "BO105"]);
  const state = await engine.serverState(args());
  assert.deepEqual(state.pending, []);
  assert.deepEqual(state.handInstalled.map((h) => h.rel), ["Mods/aircraft/BO105"], "it is a hand-installed folder again");
  assert.equal(isLink(folder), false);
});

test("the waiting list survives a new engine and is not read as the state of a server", async () => {
  const { root, instanceDir, engine, args } = setup();
  const folder = handFolder(instanceDir, "Mods/aircraft/BO105");
  const lock = lockFolder(folder);
  try {
    await engine.adopt(args({ rel: "Mods/aircraft/BO105" }));
  } finally {
    lock.restore();
  }
  const fresh = createModEngine({ savedGamesRoot: root });
  assert.equal((await fresh.serverState(args())).pending.length, 1);
  // the library listing reads every state file, a waiting list must not show up there
  assert.deepEqual((await fresh.listLibrary()).mods, []);
});

test("deleting is refused while a server has the version on", async () => {
  const { root, engine, args } = setup();
  addVersion(root, "alpha", "1", { "Mods/tech/Alpha/a.lua": "a" });
  addVersion(root, "alpha", "2", { "Mods/tech/Alpha/a.lua": "b" });
  await engine.enable(args({ modId: "alpha", version: "1" }));
  const refused = await engine.deleteFromLibrary({ modId: "alpha", version: "1" });
  assert.equal(refused.code, "in-use");
  assert.match(refused.error, /Srv/);
  assert.equal((await engine.deleteFromLibrary({ modId: "alpha" })).code, "in-use");
  // another version is free to go
  assert.equal((await engine.deleteFromLibrary({ modId: "alpha", version: "2" })).ok, true);
  assert.equal(exists(path.join(root, "_mod-library", "alpha", "versions", "2")), false);
  await engine.disable(args({ modId: "alpha" }));
  assert.equal((await engine.deleteFromLibrary({ modId: "alpha", version: "1" })).ok, true);
  assert.equal(exists(path.join(root, "_mod-library", "alpha")), false, "the last version takes the mod along");
  assert.equal((await engine.deleteFromLibrary({ modId: "alpha" })).code, "not-found");
});

test("the library listing shows names, versions and where each is on", async () => {
  const { root, engine, args } = setup();
  addVersion(root, "alpha", "1", { "Mods/tech/Alpha/a.lua": "a" });
  addVersion(root, "alpha", "2", { "Mods/tech/Alpha/a.lua": "b" });
  fs.writeFileSync(path.join(root, "_mod-library", "alpha", "mod.json"), JSON.stringify({ name: "Alpha Pack" }));
  addVersion(root, "beta", "1", { "Mods/tech/Beta/a.lua": "a" });
  await engine.enable(args({ modId: "alpha", version: "2" }));
  const { mods } = await engine.listLibrary();
  assert.deepEqual(mods.map((m) => m.name), ["Alpha Pack", "beta"]);
  assert.deepEqual(mods[0].versions, [
    { id: "1", folders: ["Mods/tech/Alpha"], enabledOn: [] },
    { id: "2", folders: ["Mods/tech/Alpha"], enabledOn: ["Srv"] },
  ]);
  assert.deepEqual((await createModEngine({ savedGamesRoot: path.join(root, "nowhere") }).listLibrary()).mods, []);
});

test("a crash during switch on is undone at the next start", async () => {
  const { root, instanceDir, engine, args } = setup();
  addVersion(root, "alpha", "1", { "Mods/tech/Alpha/a.lua": "a", "Scripts/a.lua": "a" });
  // the state a crash leaves: links and copies made, a journal, no state entry
  const library = path.join(root, "_mod-library");
  fs.mkdirSync(path.join(library, "_state"), { recursive: true });
  fs.mkdirSync(path.join(instanceDir, "Mods", "tech"), { recursive: true });
  fs.symlinkSync(path.join(library, "alpha", "versions", "1", "Mods", "tech", "Alpha"), path.join(instanceDir, "Mods", "tech", "Alpha"), "junction");
  fs.mkdirSync(path.join(instanceDir, "Scripts"));
  fs.copyFileSync(path.join(library, "alpha", "versions", "1", "Scripts", "a.lua"), path.join(instanceDir, "Scripts", "a.lua"));
  fs.writeFileSync(path.join(library, "_state", "Srv.journal.json"), JSON.stringify({ modId: "alpha", version: "1", planned: ["Mods/tech/Alpha", "Scripts/a.lua"] }));
  const undone = await engine.recover();
  assert.deepEqual(undone, ["Srv/alpha"]);
  assert.equal(exists(path.join(instanceDir, "Mods", "tech", "Alpha")), false);
  assert.equal(exists(path.join(instanceDir, "Scripts", "a.lua")), false);
  assert.equal(exists(path.join(library, "_state", "Srv.journal.json")), false);
  assert.equal(exists(path.join(library, "alpha", "versions", "1", "Mods", "tech", "Alpha", "a.lua")), true, "the library is untouched");
});

test("a journal of a switch that finished is dropped and nothing is removed", async () => {
  const { root, instanceDir, engine, args } = setup();
  addVersion(root, "alpha", "1", { "Mods/tech/Alpha/a.lua": "a" });
  await engine.enable(args({ modId: "alpha", version: "1" }));
  fs.writeFileSync(path.join(root, "_mod-library", "_state", "Srv.journal.json"), JSON.stringify({ modId: "alpha", version: "1", planned: ["Mods/tech/Alpha"] }));
  assert.deepEqual(await engine.recover(), []);
  assert.equal(isLink(path.join(instanceDir, "Mods", "tech", "Alpha")), true);
  assert.equal(exists(path.join(root, "_mod-library", "_state", "Srv.journal.json")), false);
});

test("the server state reports when mods last changed", async () => {
  const { root, engine, args } = setup();
  assert.equal((await engine.serverState(args())).changedAt, null);
  addVersion(root, "alpha", "1", { "Mods/tech/Alpha/a.lua": "a" });
  await engine.enable(args({ modId: "alpha", version: "1" }));
  const first = (await engine.serverState(args())).changedAt;
  assert.ok(first > 0);
  await engine.disable(args({ modId: "alpha" }));
  assert.ok((await engine.serverState(args())).changedAt > first);
  assert.equal((await engine.serverState({ instanceName: "Gone", instanceDir: path.join(root, "Gone") })).code, "no-instance");
});

test("renaming sets the display name, keeps the other keys and the id, and works while a version is on", async () => {
  const { root, engine, args } = setup();
  addVersion(root, "alpha", "1", { "Mods/tech/Alpha/a.lua": "a" });
  fs.writeFileSync(path.join(root, "_mod-library", "alpha", "mod.json"), JSON.stringify({ name: "Old", created: 5 }));
  await engine.enable(args({ modId: "alpha", version: "1" }));
  const done = await engine.renameMod({ modId: "alpha", name: "  New name  " });
  assert.deepEqual([done.ok, done.name], [true, "New name"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, "_mod-library", "alpha", "mod.json"), "utf8")), { name: "New name", created: 5 });
  const library = await engine.listLibrary();
  assert.deepEqual(library.mods.map((m) => [m.id, m.name, m.versions[0].enabledOn]), [["alpha", "New name", ["Srv"]]]);
  // case: a mod with no mod.json gets one
  addVersion(root, "beta", "1", { "Mods/tech/Beta/a.lua": "b" });
  assert.equal((await engine.renameMod({ modId: "beta", name: "Beta" })).ok, true);
});

test("renaming refuses an empty, a long or a control-character name, a bad id and a missing mod", async () => {
  const { root, engine } = setup();
  addVersion(root, "alpha", "1", { "Mods/tech/Alpha/a.lua": "a" });
  for (const name of ["", "   ", "x".repeat(101), "a\nb", "a\u0000b", undefined, 5]) {
    assert.equal((await engine.renameMod({ modId: "alpha", name })).code, "bad-name", JSON.stringify(name));
  }
  assert.equal((await engine.renameMod({ modId: "../x", name: "ok" })).code, "bad-id");
  assert.equal((await engine.renameMod({ modId: "ghost", name: "ok" })).code, "not-found");
  assert.equal((await engine.renameMod({ modId: "alpha", name: "x".repeat(100) })).ok, true);
});

// two hand-installed folders of one mod, one under Mods and one under CoreMods
function bo105(instanceDir) {
  const mods = handFolder(instanceDir, "Mods/aircraft/BO105");
  const core = handFolder(instanceDir, "CoreMods/aircraft/BO105");
  fs.writeFileSync(path.join(core, "core.lua"), "core");
  return { mods, core };
}

test("several folders move into the library as one mod with one version and one link each", async () => {
  const { root, instanceDir, engine, args } = setup();
  const { mods, core } = bo105(instanceDir);
  const result = await engine.adopt(args({ rels: ["Mods/aircraft/BO105", "CoreMods/aircraft/BO105"], modId: "BO105" }));
  assert.deepEqual([result.ok, result.modId, result.version], [true, "BO105", "1"]);
  assert.equal(isLink(mods) && isLink(core), true);
  assert.equal(fs.readFileSync(path.join(core, "core.lua"), "utf8"), "core");
  const library = await engine.listLibrary();
  assert.deepEqual(library.mods.map((m) => [m.id, m.versions.map((v) => v.id)]), [["BO105", ["1"]]]);
  assert.equal(exists(path.join(root, "_mod-library", "BO105", "versions", "1", "Mods", "aircraft", "BO105", "entry.lua")), true);
  assert.equal(exists(path.join(root, "_mod-library", "BO105", "versions", "1", "CoreMods", "aircraft", "BO105", "core.lua")), true);
  assert.deepEqual((await engine.serverState(args())).handInstalled, []);
  // one switch off takes both links, one switch on makes both again
  assert.equal((await engine.disable(args({ modId: "BO105" }))).ok, true);
  assert.equal(exists(mods) || exists(core), false);
  assert.equal((await engine.enable(args({ modId: "BO105", version: "1" }))).links, 2);
  assert.equal(isLink(mods) && isLink(core), true);
});

test("a rename that fails on the second folder puts the first back", async () => {
  const { root, instanceDir, engine, args } = setup();
  const { mods, core } = bo105(instanceDir);
  const lock = lockFolder(core, "EXDEV");
  try {
    const result = await engine.adopt(args({ rels: ["Mods/aircraft/BO105", "CoreMods/aircraft/BO105"], modId: "BO105" }));
    assert.equal(result.code, "failed");
  } finally {
    lock.restore();
  }
  assert.equal(isLink(mods), false);
  assert.equal(fs.readFileSync(path.join(mods, "entry.lua"), "utf8"), "hand");
  assert.equal(fs.readFileSync(path.join(core, "core.lua"), "utf8"), "core");
  assert.equal(exists(path.join(root, "_mod-library", "BO105")), false, "no half-made mod");
  assert.deepEqual((await engine.serverState(args())).pending, []);
});

test("a lock on one of several folders stages the whole move, and applying moves all of them", async () => {
  const { instanceDir, engine, args } = setup();
  const { mods, core } = bo105(instanceDir);
  const lock = lockFolder(core);
  try {
    const result = await engine.adopt(args({ rels: ["Mods/aircraft/BO105", "CoreMods/aircraft/BO105"], modId: "BO105" }));
    assert.deepEqual([result.ok, result.staged], [true, true]);
    assert.equal(isLink(mods), false, "the first folder was put back before it was staged");
    const state = await engine.serverState(args());
    assert.deepEqual(state.pending.map((p) => p.rels), [["Mods/aircraft/BO105", "CoreMods/aircraft/BO105"]]);
    assert.deepEqual(state.handInstalled, []);
    lock.locked = false;
    const moved = await engine.applyPending(args());
    assert.deepEqual(moved.done, [{ rels: ["Mods/aircraft/BO105", "CoreMods/aircraft/BO105"], modId: "BO105" }]);
  } finally {
    lock.restore();
  }
  assert.equal(isLink(mods) && isLink(core), true);
});

test("a staged entry with the old rel key still reads and applies", async () => {
  const { root, instanceDir, engine, args } = setup();
  const folder = handFolder(instanceDir, "Mods/aircraft/BO105");
  fs.mkdirSync(path.join(root, "_mod-library", "_state"), { recursive: true });
  fs.writeFileSync(path.join(root, "_mod-library", "_state", "Srv.pending.json"), JSON.stringify({ entries: [{ rel: "Mods/aircraft/BO105", modId: "BO105", version: "1", at: 1, lastError: null }] }));
  assert.deepEqual((await engine.serverState(args())).pending.map((p) => p.rels), [["Mods/aircraft/BO105"]]);
  assert.equal((await engine.applyPending(args())).done.length, 1);
  assert.equal(isLink(folder), true);
});

test("cancelling by one folder of a waiting move takes the whole move", async () => {
  const { instanceDir, engine, args } = setup();
  const { core } = bo105(instanceDir);
  const lock = lockFolder(core);
  try {
    await engine.adopt(args({ rels: ["Mods/aircraft/BO105", "CoreMods/aircraft/BO105"], modId: "BO105" }));
  } finally {
    lock.restore();
  }
  const cancelled = await engine.cancelPending(args({ rel: "CoreMods/aircraft/BO105" }));
  assert.deepEqual([cancelled.ok, cancelled.modId], [true, "BO105"]);
  const state = await engine.serverState(args());
  assert.deepEqual(state.pending, []);
  assert.deepEqual(state.handInstalled.map((h) => h.rel).sort(), ["CoreMods/aircraft/BO105", "Mods/aircraft/BO105"]);
});

test("a list of folders is refused when it is empty, too long, listed twice or holds a bad path or a missing folder", async () => {
  const { instanceDir, engine, args } = setup();
  handFolder(instanceDir, "Mods/aircraft/BO105");
  for (const rels of [[], ["Mods/aircraft/BO105", "Config/x/y"], ["Mods/aircraft/BO105", "mods/AIRCRAFT/bo105"], Array.from({ length: 11 }, (_, i) => `Mods/a/F${i}`), "Mods/aircraft/BO105"]) {
    assert.equal((await engine.adopt(args({ rels }))).code, "bad-path", JSON.stringify(rels));
  }
  assert.equal((await engine.adopt(args({ rels: ["Mods/aircraft/BO105", "CoreMods/aircraft/BO105"], modId: "BO105" }))).code, "not-hand-installed");
  assert.equal(isLink(path.join(instanceDir, "Mods", "aircraft", "BO105")), false, "nothing moved");
});

// section: merging two mods

const lib = (root, ...parts) => path.join(root, "_mod-library", ...parts);
const version = (root, modId, v, ...parts) => lib(root, modId, "versions", v, ...parts);

test("merging folds the source version into the target and removes the emptied source mod", async () => {
  const { root, instanceDir, engine, args } = setup();
  addVersion(root, "BO105", "1", { "Mods/aircraft/BO105/entry.lua": "mods" });
  addVersion(root, "BO105_core", "1", { "CoreMods/aircraft/BO105/core.lua": "core", "Mods/aircraft/BO105/extra.lua": "extra" });
  const merged = await engine.mergeMods({ sourceId: "BO105_core", sourceVersion: "1", targetId: "BO105", targetVersion: "1" });
  assert.deepEqual([merged.ok, merged.targetId, merged.targetVersion, merged.sourceRemoved], [true, "BO105", "1", true]);
  assert.equal(fs.readFileSync(version(root, "BO105", "1", "CoreMods", "aircraft", "BO105", "core.lua"), "utf8"), "core");
  assert.equal(fs.readFileSync(version(root, "BO105", "1", "Mods", "aircraft", "BO105", "extra.lua"), "utf8"), "extra", "a folder on both sides is merged");
  assert.equal(fs.readFileSync(version(root, "BO105", "1", "Mods", "aircraft", "BO105", "entry.lua"), "utf8"), "mods");
  assert.equal(exists(lib(root, "BO105_core")), false, "the emptied source mod is gone");
  assert.equal(exists(lib(root, "_state", "_merge", "journal.json")), false, "no journal is left");
  assert.deepEqual((await engine.listLibrary()).mods.map((m) => m.id), ["BO105"]);
  // the merged mod switches on with a link for each folder
  const on = await engine.enable(args({ modId: "BO105", version: "1" }));
  assert.equal(on.links, 2);
  assert.equal(isLink(path.join(instanceDir, "CoreMods", "aircraft", "BO105")), true);
});

test("a source with another version stays, with only the merged version gone", async () => {
  const { root, engine } = setup();
  addVersion(root, "a", "1", { "Mods/tech/A/a.lua": "a" });
  addVersion(root, "b", "1", { "Mods/tech/B/b.lua": "b1" });
  addVersion(root, "b", "2", { "Mods/tech/B/b.lua": "b2" });
  const merged = await engine.mergeMods({ sourceId: "b", sourceVersion: "1", targetId: "a", targetVersion: "1" });
  assert.deepEqual([merged.ok, merged.sourceRemoved], [true, false]);
  assert.equal(exists(version(root, "b", "1")), false);
  assert.equal(fs.readFileSync(version(root, "b", "2", "Mods", "tech", "B", "b.lua"), "utf8"), "b2");
  assert.equal(fs.readFileSync(version(root, "a", "1", "Mods", "tech", "B", "b.lua"), "utf8"), "b1");
});

test("a path that both versions hold refuses the merge before anything moves, whatever the case", async () => {
  const { root, engine } = setup();
  addVersion(root, "a", "1", { "Mods/tech/Same/File.lua": "a" });
  addVersion(root, "b", "1", { "CoreMods/x/Y/y.lua": "y", "mods/TECH/same/file.LUA": "b" });
  const refused = await engine.mergeMods({ sourceId: "b", sourceVersion: "1", targetId: "a", targetVersion: "1" });
  assert.equal(refused.code, "conflict");
  assert.match(refused.error, /is in both mods\. Nothing was moved/);
  assert.equal(exists(version(root, "b", "1", "CoreMods", "x", "Y", "y.lua")), true, "nothing moved");
  assert.equal(exists(version(root, "a", "1", "CoreMods")), false);
  assert.equal(exists(lib(root, "_state", "_merge", "journal.json")), false);
});

test("a merge is refused for the same mod, a missing version, a bad id, an on version and a running download", async () => {
  const { root, engine, args } = setup();
  addVersion(root, "a", "1", { "Mods/tech/A/a.lua": "a" });
  addVersion(root, "b", "1", { "Mods/tech/B/b.lua": "b" });
  const merge = (extra = {}) => engine.mergeMods({ sourceId: "b", sourceVersion: "1", targetId: "a", targetVersion: "1", ...extra });
  assert.equal((await merge({ targetId: "b" })).code, "same-mod");
  assert.equal((await merge({ sourceVersion: "9" })).code, "no-version");
  assert.equal((await merge({ targetId: "ghost" })).code, "no-version");
  assert.equal((await merge({ sourceId: "../x" })).code, "bad-id");
  assert.equal((await merge({ targetVersion: undefined })).code, "bad-id");
  // case: a download holds the source version
  const open = await engine.openDownload({ modId: "b", version: "1" });
  assert.equal((await merge()).code, "busy");
  open.release();
  // case: a server has the target on
  await engine.enable(args({ modId: "a", version: "1" }));
  const inUse = await merge();
  assert.equal(inUse.code, "in-use");
  assert.match(inUse.error, /a version 1 is on for Srv/);
  assert.equal(exists(version(root, "b", "1", "Mods", "tech", "B", "b.lua")), true);
});

test("a lock on one folder puts every moved entry back and leaves no journal", async () => {
  const { root, engine } = setup();
  addVersion(root, "a", "1", { "Mods/tech/A/a.lua": "a" });
  addVersion(root, "b", "1", { "CoreMods/x/B/b.lua": "b", "Liveries/F-16C/Skin/s.lua": "s", "Scripts/hook.lua": "h" });
  const locked = version(root, "b", "1", "Scripts");
  const original = fsp.rename;
  mock.method(fsp, "rename", async (from, to) => {
    if (path.resolve(from) === path.resolve(locked)) throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    return original(from, to);
  });
  let result;
  try {
    result = await engine.mergeMods({ sourceId: "b", sourceVersion: "1", targetId: "a", targetVersion: "1" });
  } finally {
    fsp.rename.mock.restore();
  }
  assert.equal(result.code, "locked");
  assert.match(result.error, /in use, most likely by the running server/);
  assert.match(result.error, /Stop the server/);
  assert.deepEqual(fs.readdirSync(version(root, "b", "1")).sort(), ["CoreMods", "Liveries", "Scripts"], "the source is whole again");
  assert.deepEqual(fs.readdirSync(version(root, "a", "1")), ["Mods"], "the target is as it was");
  assert.equal(exists(lib(root, "_state", "_merge", "journal.json")), false);
  // case: with the lock gone the same merge works
  assert.equal((await engine.mergeMods({ sourceId: "b", sourceVersion: "1", targetId: "a", targetVersion: "1" })).ok, true);
});

test("a merge that a crash cut off is undone at the next start, and a finished one is cleaned up", async () => {
  const { root, engine } = setup();
  addVersion(root, "a", "1", { "Mods/tech/A/a.lua": "a" });
  addVersion(root, "b", "1", { "CoreMods/x/B/b.lua": "b", "Liveries/F-16C/Skin/s.lua": "s" });
  // case: the first rename happened, the second did not
  fs.renameSync(version(root, "b", "1", "CoreMods"), version(root, "a", "1", "CoreMods"));
  const journalDir = lib(root, "_state", "_merge");
  fs.mkdirSync(journalDir, { recursive: true });
  const moves = [
    { from: version(root, "b", "1", "CoreMods"), to: version(root, "a", "1", "CoreMods") },
    { from: version(root, "b", "1", "Liveries"), to: version(root, "a", "1", "Liveries") },
  ];
  const journal = { sourceId: "b", sourceVersion: "1", targetId: "a", targetVersion: "1", moves, phase: "moving", startedAt: 1 };
  fs.writeFileSync(path.join(journalDir, "journal.json"), JSON.stringify(journal));
  const undone = await engine.recover();
  assert.deepEqual(undone, ["merge of b into a"]);
  assert.equal(exists(version(root, "b", "1", "CoreMods", "x", "B", "b.lua")), true, "the moved entry is back");
  assert.equal(exists(version(root, "a", "1", "CoreMods")), false);
  assert.equal(exists(path.join(journalDir, "journal.json")), false);
  // case: every move happened, only the clean up was cut off
  for (const move of moves) fs.renameSync(move.from, move.to);
  fs.writeFileSync(path.join(journalDir, "journal.json"), JSON.stringify({ ...journal, phase: "moved" }));
  assert.deepEqual(await engine.recover(), ["merge of b into a"]);
  assert.equal(exists(lib(root, "b")), false, "the emptied source is gone");
  assert.equal(exists(version(root, "a", "1", "Liveries", "F-16C", "Skin", "s.lua")), true);
  assert.equal(exists(path.join(journalDir, "journal.json")), false);
});

test("a journal that names a path outside the library moves nothing", async () => {
  const { root, engine } = setup();
  const outside = path.join(root, "Srv", "secret.txt");
  fs.writeFileSync(outside, "x");
  const journalDir = lib(root, "_state", "_merge");
  fs.mkdirSync(journalDir, { recursive: true });
  fs.writeFileSync(path.join(journalDir, "journal.json"), JSON.stringify({ sourceId: "b", sourceVersion: "1", targetId: "a", targetVersion: "1", phase: "moving", moves: [{ from: path.join(root, "Srv", "stolen.txt"), to: outside }] }));
  await engine.recover();
  assert.equal(exists(outside), true);
  assert.equal(exists(path.join(root, "Srv", "stolen.txt")), false);
});

test("a source that holds a link is refused", async () => {
  const { root, engine } = setup();
  addVersion(root, "a", "1", { "Mods/tech/A/a.lua": "a" });
  addVersion(root, "b", "1", { "Mods/tech/B/b.lua": "b" });
  fs.symlinkSync(version(root, "a", "1", "Mods"), version(root, "b", "1", "Link"));
  const refused = await engine.mergeMods({ sourceId: "b", sourceVersion: "1", targetId: "a", targetVersion: "1" });
  assert.equal(refused.code, "conflict");
  assert.match(refused.error, /link or a special file/);
});

// section: changing where a folder lands

const moveArgs = (extra = {}) => ({ modId: "a", version: "1", from: "Mods/tech/A", to: "Mods/aircraft/A", ...extra });

test("the listing names the own folders of each version across the roots", async () => {
  const { root, engine } = setup();
  addVersion(root, "a", "1", { "Mods/aircraft/BO105/x.lua": "x", "CoreMods/aircraft/BO105/y.lua": "y", "Liveries/F-16C/Skin/s.lua": "s", "Scripts/hook.lua": "h", "Mods/loose.txt": "l" });
  assert.deepEqual((await engine.listLibrary()).mods[0].versions[0].folders, ["Mods/aircraft/BO105", "CoreMods/aircraft/BO105", "Liveries/F-16C/Skin"]);
});

test("moving a folder renames it inside the version and removes the group it emptied", async () => {
  const { root, engine } = setup();
  addVersion(root, "a", "1", { "Mods/tech/A/entry.lua": "a", "Mods/tech/A/sub/more.lua": "m" });
  fs.writeFileSync(path.join(root, "_mod-library", "a", "destinations.json"), JSON.stringify({ destinations: { A: "Mods/tech/A", Other: "Mods/tech/Other" } }));
  const result = await engine.moveFolder(moveArgs());
  assert.deepEqual([result.ok, result.from, result.to], [true, "Mods/tech/A", "Mods/aircraft/A"]);
  assert.equal(fs.readFileSync(version(root, "a", "1", "Mods", "aircraft", "A", "sub", "more.lua"), "utf8"), "m");
  assert.equal(exists(version(root, "a", "1", "Mods", "tech")), false, "the emptied group is gone");
  assert.equal(exists(version(root, "a", "1", "Mods")), true, "the root still holds the new group");
  assert.deepEqual(JSON.parse(fs.readFileSync(lib(root, "a", "destinations.json"), "utf8")), { destinations: { A: "Mods/aircraft/A", Other: "Mods/tech/Other" } });
  // case: to another root, the old root goes when it is empty
  assert.equal((await engine.moveFolder(moveArgs({ from: "Mods/aircraft/A", to: "CoreMods/aircraft/A" }))).ok, true);
  assert.equal(exists(version(root, "a", "1", "Mods")), false);
  assert.deepEqual((await engine.listLibrary()).mods[0].versions[0].folders, ["CoreMods/aircraft/A"]);
});

test("the moved folder is linked at its new place by a switch-on", async () => {
  const { root, instanceDir, engine, args } = setup();
  addVersion(root, "a", "1", { "Mods/tech/A/entry.lua": "a" });
  await engine.moveFolder(moveArgs());
  await engine.enable(args({ modId: "a", version: "1" }));
  assert.equal(isLink(path.join(instanceDir, "Mods", "aircraft", "A")), true);
  assert.equal(exists(path.join(instanceDir, "Mods", "tech", "A")), false);
});

test("moving a folder is refused for a bad path, a placeholder, a forbidden root, the same place and a missing folder", async () => {
  const { root, engine } = setup();
  addVersion(root, "a", "1", { "Mods/tech/A/entry.lua": "a" });
  for (const to of ["Mods/tech", "Config/x/A", "Mods/../x/A", "Mods/<unit>/A", "Scripts/x/A", "Mods/tech/A/..", "", undefined]) {
    assert.equal((await engine.moveFolder(moveArgs({ to }))).code, "bad-path", String(to));
  }
  assert.equal((await engine.moveFolder(moveArgs({ to: "mods/TECH/a" }))).code, "bad-path", "the same place in another case");
  assert.equal((await engine.moveFolder(moveArgs({ from: "Mods/tech/Missing" }))).code, "not-found");
  assert.equal((await engine.moveFolder(moveArgs({ modId: "ghost" }))).code, "no-version");
  assert.equal((await engine.moveFolder(moveArgs({ modId: "../x" }))).code, "bad-id");
  assert.equal((await engine.moveFolder(moveArgs({ version: undefined }))).code, "bad-id");
  assert.equal(exists(version(root, "a", "1", "Mods", "tech", "A", "entry.lua")), true, "nothing moved");
});

test("moving a folder is refused when the destination exists in any case, a server has the version on or a download holds it", async () => {
  const { root, engine, args } = setup();
  addVersion(root, "a", "1", { "Mods/tech/A/entry.lua": "a", "Mods/aircraft/Taken/t.lua": "t" });
  const taken = await engine.moveFolder(moveArgs({ to: "Mods/AIRCRAFT/taken" }));
  assert.equal(taken.code, "exists");
  const download = await engine.openDownload({ modId: "a", version: "1" });
  assert.equal((await engine.moveFolder(moveArgs())).code, "busy");
  download.release();
  await engine.enable(args({ modId: "a", version: "1" }));
  const inUse = await engine.moveFolder(moveArgs());
  assert.equal(inUse.code, "in-use");
  assert.match(inUse.error, /is on for Srv/);
  assert.equal(exists(version(root, "a", "1", "Mods", "tech", "A", "entry.lua")), true);
});

test("a locked folder is refused with the stop-the-server message and stays where it is", async () => {
  const { root, engine } = setup();
  addVersion(root, "a", "1", { "Mods/tech/A/entry.lua": "a" });
  const locked = version(root, "a", "1", "Mods", "tech", "A");
  const original = fsp.rename;
  mock.method(fsp, "rename", async (from, to) => {
    if (path.resolve(from) === path.resolve(locked)) throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    return original(from, to);
  });
  let result;
  try {
    result = await engine.moveFolder(moveArgs());
  } finally {
    fsp.rename.mock.restore();
  }
  assert.equal(result.code, "locked");
  assert.match(result.error, /Stop the server and try again/);
  assert.equal(exists(locked), true);
});
