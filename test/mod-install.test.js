const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { createInstallManager, diskCheck, formatBytes } = require("../src/modInstall");
const realSevenZip = require("../src/sevenZip");

const GIB = 1024 * 1024 * 1024;

// a stand-in for 7-Zip: an "archive" is a json file naming the files it holds
const fakeSevenZip = {
  hasArchiveExtension: realSevenZip.hasArchiveExtension,
  async listArchive(archivePath) {
    let content;
    try {
      content = JSON.parse(fs.readFileSync(archivePath, "utf8"));
    } catch {
      return { ok: false, error: "The archive could not be read." };
    }
    return { ok: true, totalSize: content.size ?? 100, fileCount: Object.keys(content.files).length };
  },
  async extractArchive(archivePath, destDir) {
    const content = JSON.parse(fs.readFileSync(archivePath, "utf8"));
    for (const [rel, text] of Object.entries(content.files)) {
      fs.mkdirSync(path.dirname(path.join(destDir, rel)), { recursive: true });
      fs.writeFileSync(path.join(destDir, rel), text);
    }
    return { ok: true };
  },
};

// a manager on a fresh saved games folder, with plenty of disk unless told otherwise
function setup({ free = 100 * GIB } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mod-install-"));
  const state = { free };
  const manager = createInstallManager({ savedGamesRoot: root, sevenZip: fakeSevenZip, freeBytes: async () => state.free, now: () => 1000 });
  return { root, state, manager };
}

// puts a fake archive where the job wants it and hands it over
async function giveArchive(manager, name, files, size) {
  fs.writeFileSync(manager.incomingPath(name), JSON.stringify({ files, size }));
  const result = manager.addPart(name);
  await manager.idle();
  return result;
}

const library = (root, ...parts) => path.join(root, "_mod-library", ...parts);

test("an unstructured archive is reviewed and lands in the library as one version", async () => {
  const { root, manager } = setup();
  assert.equal((await manager.start({ requestedBy: "tester" })).ok, true);
  assert.equal((await giveArchive(manager, "AirPack.zip", { "wrapper/AirPack/entry.lua": "e", "wrapper/AirPack/Shapes/a.edm": "s" })).ok, true);
  const status = manager.status();
  assert.equal(status.state, "review");
  assert.deepEqual(status.parts[0].items.map((i) => [i.source, i.destination]), [["AirPack", "Mods/tech/AirPack"]]);
  assert.deepEqual(status.parts[0].wrappers, ["wrapper"]);

  const done = await manager.commit({ modId: "air-pack", name: "Air Pack", version: "1.0" });
  assert.equal(done.ok, true);
  assert.equal(fs.readFileSync(library(root, "air-pack", "versions", "1.0", "Mods", "tech", "AirPack", "entry.lua"), "utf8"), "e");
  assert.equal(JSON.parse(fs.readFileSync(library(root, "air-pack", "mod.json"), "utf8")).name, "Air Pack");
  assert.equal(fs.existsSync(library(root, "_staging", status.id)), false, "the staging is gone");
  assert.equal(manager.status().state, "done");
});

test("a mod of two archives becomes one version", async () => {
  const { root, manager } = setup();
  await manager.start({ requestedBy: "t" });
  await giveArchive(manager, "Heli-mods.zip", { "Mods/tech/HeliTools/entry.lua": "t" });
  await giveArchive(manager, "Heli-core.7z", { "CoreMods/aircraft/Heli/entry.lua": "h" });
  assert.equal(manager.status().parts.length, 2);
  assert.equal((await manager.commit({ modId: "heli", name: "Heli", version: "1" })).ok, true);
  assert.equal(fs.existsSync(library(root, "heli", "versions", "1", "Mods", "tech", "HeliTools", "entry.lua")), true);
  assert.equal(fs.existsSync(library(root, "heli", "versions", "1", "CoreMods", "aircraft", "Heli", "entry.lua")), true);
});

test("two archives with the same file are refused at the commit and nothing is installed", async () => {
  const { root, manager } = setup();
  await manager.start({ requestedBy: "t" });
  await giveArchive(manager, "one.zip", { "Mods/tech/X/a.lua": "1" });
  await giveArchive(manager, "two.zip", { "Mods/tech/X/a.lua": "2" });
  const result = await manager.commit({ modId: "x", name: "X", version: "1" });
  assert.equal(result.ok, false);
  assert.match(result.error, /two archives/);
  assert.equal(fs.existsSync(library(root, "x")), false);
  assert.equal(manager.status().state, "review", "the job stays open so a part can be removed");
  assert.equal((await manager.removePart(2)).ok, true);
  assert.equal((await manager.commit({ modId: "x", name: "X", version: "1" })).ok, true);
});

test("the user's choices change the destination, drop an item and place a loose file", async () => {
  const { root, manager } = setup();
  await manager.start({ requestedBy: "t" });
  await giveArchive(manager, "m.zip", { "AirPack/entry.lua": "e", "Skin/description.lua": "d", "readme.txt": "r" });
  const status = manager.status();
  const skin = status.parts[0].items.find((i) => i.source === "Skin");
  const air = status.parts[0].items.find((i) => i.source === "AirPack");
  // the livery has no unit yet, the commit refuses until it is typed
  const refused = await manager.commit({ modId: "m", name: "M", version: "1" });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /placeholder/);
  manager.update({
    placements: [
      { part: 1, index: skin.index, destination: "Liveries/F-16C/Skin" },
      { part: 1, index: air.index, destination: "CoreMods/tech/AirPack" },
      { part: 1, loose: true, index: 0, destination: "Docs/readme.txt", drop: false },
    ],
  });
  assert.equal((await manager.commit({ modId: "m", name: "M", version: "1" })).ok, true);
  assert.equal(fs.existsSync(library(root, "m", "versions", "1", "Liveries", "F-16C", "Skin", "description.lua")), true);
  assert.equal(fs.existsSync(library(root, "m", "versions", "1", "CoreMods", "tech", "AirPack", "entry.lua")), true);
  assert.equal(fs.readFileSync(library(root, "m", "versions", "1", "Docs", "readme.txt"), "utf8"), "r");
});

test("loose files that were not placed are not installed, and an empty choice is refused", async () => {
  const { root, manager } = setup();
  await manager.start({ requestedBy: "t" });
  await giveArchive(manager, "m.zip", { "AirPack/entry.lua": "e", "readme.txt": "r" });
  manager.update({ placements: [{ part: 1, index: 0, drop: true }] });
  assert.equal((await manager.commit({ modId: "m", name: "M", version: "1" })).code, "empty");
  manager.update({ placements: [{ part: 1, index: 0, drop: false }] });
  assert.equal((await manager.commit({ modId: "m", name: "M", version: "1" })).ok, true);
  assert.equal(fs.existsSync(library(root, "m", "versions", "1", "readme.txt")), false);
});

test("a new version of an existing mod keeps the name, an existing version is refused", async () => {
  const { root, manager } = setup();
  await manager.start({ requestedBy: "t" });
  await giveArchive(manager, "m.zip", { "AirPack/entry.lua": "v1" });
  await manager.commit({ modId: "m", name: "First Name", version: "1" });
  await manager.start({ requestedBy: "t" });
  await giveArchive(manager, "m2.zip", { "AirPack/entry.lua": "v2" });
  assert.equal((await manager.commit({ modId: "m", name: "Other Name", version: "1" })).code, "exists");
  assert.equal((await manager.commit({ modId: "m", name: "Other Name", version: "2" })).ok, true);
  assert.equal(JSON.parse(fs.readFileSync(library(root, "m", "mod.json"), "utf8")).name, "First Name");
  assert.equal(fs.readFileSync(library(root, "m", "versions", "1", "Mods", "tech", "AirPack", "entry.lua"), "utf8"), "v1", "the old version is untouched");
});

test("only one job at a time, and a finished or cancelled one frees the place", async () => {
  const { root, manager } = setup();
  assert.equal((await manager.start({ requestedBy: "a" })).ok, true);
  assert.equal((await manager.start({ requestedBy: "b" })).code, "busy");
  const id = manager.status().id;
  assert.equal((await manager.cancel()).ok, true);
  assert.equal(fs.existsSync(library(root, "_staging", id)), false);
  assert.equal((await manager.start({ requestedBy: "b" })).ok, true);
  assert.equal((await manager.cancel()).ok, true);
  assert.equal((await manager.cancel()).code, "no-job");
});

test("a bad archive, a wrong extension and a link inside are refused and the job stays open", async () => {
  const { manager } = setup();
  await manager.start({ requestedBy: "t" });
  fs.writeFileSync(manager.incomingPath("broken.zip"), "not json");
  manager.addPart("broken.zip");
  await manager.idle();
  assert.equal(manager.status().state, "waiting");
  assert.match(manager.status().lastError, /could not be read/);
  fs.writeFileSync(manager.incomingPath("tool.exe"), JSON.stringify({ files: { "a.lua": "x" } }));
  manager.addPart("tool.exe");
  await manager.idle();
  assert.match(manager.status().lastError, /Only zip, 7z and rar/);
  await giveArchive(manager, "ok.zip", { "AirPack/entry.lua": "e" });
  assert.equal(manager.status().state, "review");
  assert.equal(manager.status().lastError, "");
});

test("an unpacked folder that holds a link is refused and removed", async () => {
  const { root, manager } = setup();
  const linkSevenZip = {
    ...fakeSevenZip,
    async extractArchive(archive, dest) {
      fs.mkdirSync(path.join(dest, "Mod"), { recursive: true });
      fs.writeFileSync(path.join(dest, "Mod", "entry.lua"), "e");
      fs.symlinkSync("/etc", path.join(dest, "Mod", "evil"));
      return { ok: true };
    },
  };
  const m = createInstallManager({ savedGamesRoot: root, sevenZip: linkSevenZip, freeBytes: async () => 100 * GIB });
  await m.start({ requestedBy: "t" });
  fs.writeFileSync(m.incomingPath("a.zip"), JSON.stringify({ files: { x: "x" } }));
  m.addPart("a.zip");
  await m.idle();
  assert.match(m.status().lastError, /holds a link/);
  assert.equal(m.status().parts.length, 0);
  assert.equal(fs.existsSync(path.join(root, "_mod-library", "_staging", m.status().id, "parts", "1")), false);
});

test("disk space: twice the package plus the reserve, checked before the archive is taken", async () => {
  assert.equal(diskCheck({ bytes: 1 * GIB, free: 13 * GIB }).ok, true);
  const short = diskCheck({ bytes: 1 * GIB, free: 11 * GIB });
  assert.equal(short.ok, false);
  assert.match(short.error, /12\.0 GB are needed/);
  assert.match(short.error, /11\.0 GB are free/);
  assert.equal(formatBytes(2048), "2 KB");

  const { manager } = setup({ free: 11 * GIB });
  await manager.start({ requestedBy: "t" });
  assert.equal((await manager.checkSpace(1 * GIB)).ok, false);
  assert.equal((await manager.checkSpace(0.4 * GIB)).ok, true);
});

test("an unpacked size too big for the disk is refused before unpacking", async () => {
  const { manager } = setup({ free: 12 * GIB });
  await manager.start({ requestedBy: "t" });
  fs.writeFileSync(manager.incomingPath("big.zip"), JSON.stringify({ files: { "A/entry.lua": "e" }, size: 5 * GIB }));
  manager.addPart("big.zip");
  await manager.idle();
  assert.match(manager.status().lastError, /Not enough disk space/);
  assert.equal(manager.status().parts.length, 0);
});

test("an incoming path never leaves the job folder, and at most 8 archives are taken", async () => {
  const { root, manager } = setup();
  await manager.start({ requestedBy: "t" });
  const p = manager.incomingPath("../../escape.zip");
  assert.equal(path.dirname(p), path.join(root, "_mod-library", "_staging", manager.status().id, "incoming"));
  for (let i = 1; i <= 8; i += 1) await giveArchive(manager, `p${i}.zip`, { [`Mods/tech/M${i}/entry.lua`]: "e" });
  fs.writeFileSync(manager.incomingPath("p9.zip"), JSON.stringify({ files: { "A/entry.lua": "e" } }));
  assert.equal(manager.addPart("p9.zip").code, "too-many");
});

test("bad ids are refused at the commit, and the staging left by a crash is removed at start", async () => {
  const { root, manager } = setup();
  await manager.start({ requestedBy: "t" });
  await giveArchive(manager, "m.zip", { "A/entry.lua": "e" });
  for (const modId of ["../x", "a/b", "", ".hidden", "_state"]) assert.equal((await manager.commit({ modId, name: "n", version: "1" })).code, "bad-id", modId);
  assert.equal((await manager.commit({ modId: "ok", name: "n", version: "../1" })).code, "bad-id");
  assert.equal(fs.existsSync(path.join(root, "_mod-library", "_staging")), true);
  await manager.recover();
  assert.equal(fs.existsSync(path.join(root, "_mod-library", "_staging")), false);
});

// the same flow with the real 7-Zip program, only where one is installed
const available = spawnSync(realSevenZip.resolveSevenZip(), ["i"], { stdio: "ignore" }).status === 0;
test("the real 7-Zip unpacks the user's kind of unstructured archive", { skip: available ? false : "7z is not available here" }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mod-install-real-"));
  const src = path.join(root, "src");
  fs.mkdirSync(path.join(src, "unstructured", "AirRacePylons", "Shapes"), { recursive: true });
  fs.writeFileSync(path.join(src, "unstructured", "AirRacePylons", "entry.lua"), "e");
  fs.writeFileSync(path.join(src, "unstructured", "AirRacePylons", "Shapes", "a.edm"), "s");
  const archive = path.join(root, "pylons.zip");
  spawnSync(realSevenZip.resolveSevenZip(), ["a", archive, "unstructured"], { cwd: src });
  const manager = createInstallManager({ savedGamesRoot: root, freeBytes: async () => 100 * GIB });
  await manager.start({ requestedBy: "t" });
  fs.copyFileSync(archive, manager.incomingPath("pylons.zip"));
  manager.addPart("pylons.zip");
  await manager.idle();
  assert.equal(manager.status().state, "review", manager.status().lastError);
  assert.equal(manager.status().parts[0].items[0].destination, "Mods/tech/AirRacePylons");
  assert.equal((await manager.commit({ modId: "pylons", name: "Pylons", version: "1" })).ok, true);
  assert.equal(fs.existsSync(library(root, "pylons", "versions", "1", "Mods", "tech", "AirRacePylons", "Shapes", "a.edm")), true);
});

test("remembered destinations are stored per mod, read back, and an edit ends the guess", async () => {
  const { manager } = setup();
  await manager.start({ requestedBy: "tester" });
  await giveArchive(manager, "Heli.zip", { "Heli/entry.lua": "e" });
  // case: an edited destination is no longer a guess
  const edited = manager.update({ placements: [{ part: 1, index: 0, destination: "Mods/tech/Custom" }] });
  assert.equal(edited.status.parts[0].items[0].guessed, false);
  const done = await manager.commit({ modId: "heli", name: "Heli", version: "1", remember: true });
  assert.equal(done.ok, true);
  assert.deepEqual((await manager.destinationsOf("heli")).destinations, { Heli: "Mods/tech/Custom" });
  // a mod without memory, and a bad id
  assert.deepEqual((await manager.destinationsOf("other")).destinations, {});
  assert.equal((await manager.destinationsOf("../x")).ok, false);
});

test("nothing is remembered unless asked", async () => {
  const { manager } = setup();
  await manager.start({ requestedBy: "tester" });
  await giveArchive(manager, "Heli.zip", { "Heli/entry.lua": "e" });
  await manager.commit({ modId: "heli", name: "Heli", version: "1" });
  assert.deepEqual((await manager.destinationsOf("heli")).destinations, {});
});
