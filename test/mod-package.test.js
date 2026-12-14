const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { analysePart, validateDestination, planCommit, commitParts } = require("../src/modPackage");

// writes files into a fresh folder, paths relative to it, a path ending in / makes an empty folder
function makeTree(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mod-package-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, ...rel.split("/"));
    if (rel.endsWith("/")) fs.mkdirSync(full, { recursive: true });
    else {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
  }
  return dir;
}

const read = (dir, rel) => fs.readFileSync(path.join(dir, ...rel.split("/")), "utf8");
const exists = (dir, rel) => fs.existsSync(path.join(dir, ...rel.split("/")));

test("an archive with a wrapper folder around the mod folder is guessed into Mods/tech", async () => {
  // the shape of the user's unstructured test archive
  const dir = makeTree({
    "wrapper/AirPack/entry.lua": "e",
    "wrapper/AirPack/Database/db.lua": "d",
    "wrapper/AirPack/Shapes/a.edm": "s",
    "wrapper/AirPack/Textures/a.png": "t",
  });
  const result = await analysePart(dir);
  assert.equal(result.ok, true);
  assert.deepEqual(result.wrappers, ["wrapper"]);
  assert.equal(result.rootRel, "wrapper");
  assert.deepEqual(result.items, [{ kind: "mod", source: "AirPack", destination: "Mods/tech/AirPack", guessed: true, name: "AirPack", reason: "" }]);
  assert.deepEqual(result.loose, []);
});

test("an archive that already has the structure is kept as it is", async () => {
  const dir = makeTree({ "Mods/tech/AirPack/entry.lua": "e", "CoreMods/aircraft/Heli/entry.lua": "h", "Scripts/Hooks/x.lua": "x" });
  const result = await analysePart(dir);
  assert.deepEqual(result.items.map((i) => [i.kind, i.source, i.destination, i.guessed]), [
    ["structure", "CoreMods", "CoreMods", false],
    ["structure", "Mods", "Mods", false],
    ["structure", "Scripts", "Scripts", false],
  ]);
  assert.deepEqual(result.wrappers, []);
});

test("an unstructured mod that calls make_flyable is guessed into Mods/aircraft, with the reason", async () => {
  const flat = makeTree({ "Heli/entry.lua": 'declare_plugin("Heli", {})\nmake_flyable("Heli", current_mod_path)', "Heli/a.txt": "a" });
  const [item] = (await analysePart(flat)).items;
  assert.equal(item.destination, "Mods/aircraft/Heli");
  assert.equal(item.reason, "entry.lua calls make_flyable");
  // the files of the archive lie flat, the fallback name is the folder
  const loose = makeTree({ "entry.lua": "make_flyable ( 'x' )" });
  assert.equal((await analysePart(loose, { fallbackName: "Plane" })).items[0].destination, "Mods/aircraft/Plane");
  // a plain plugin, and a word that only contains the name, stay tech
  const plain = makeTree({ "Pylons/entry.lua": 'declare_plugin("P", {})\n-- not_make_flyable_here\nplugin_done()' });
  const [tech] = (await analysePart(plain)).items;
  assert.deepEqual([tech.destination, tech.reason], ["Mods/tech/Pylons", ""]);
});

test("a structure folder lists the mod folders inside it, and stops at a marked folder", async () => {
  const dir = makeTree({
    "Mods/tech/AirPack/entry.lua": "e",
    "Mods/tech/AirPack/Sub/entry.lua": "inner mod, not listed",
    "Mods/services/Other/entry.lua": "o",
    "Liveries/F-16C/Blue/description.lua": "l",
    "Scripts/Hooks/x.lua": "x",
  });
  const result = await analysePart(dir);
  const of = (name) => result.items.find((i) => i.source === name).contains;
  assert.deepEqual(of("Mods").map((c) => [c.kind, c.name, c.path]), [
    ["mod", "Other", "Mods/services/Other"],
    ["mod", "AirPack", "Mods/tech/AirPack"],
  ]);
  assert.deepEqual(of("Liveries").map((c) => [c.kind, c.name]), [["livery", "Blue"]]);
  assert.deepEqual(of("Scripts"), []);
});

test("a wrapper around an archive with structure is stripped, the structure folder alone is not a wrapper", async () => {
  const wrapped = makeTree({ "pack-1.0/Mods/tech/A/entry.lua": "e" });
  const r1 = await analysePart(wrapped);
  assert.deepEqual(r1.wrappers, ["pack-1.0"]);
  assert.equal(r1.items[0].destination, "Mods");
  const alone = makeTree({ "Mods/tech/A/entry.lua": "e" });
  assert.deepEqual((await analysePart(alone)).wrappers, []);
  const twice = makeTree({ "outer/inner/AirPack/entry.lua": "e" });
  assert.deepEqual((await analysePart(twice)).wrappers, ["outer", "inner"]);
});

test("a single folder that holds a marker is the mod, not a wrapper", async () => {
  const dir = makeTree({ "AirPack/entry.lua": "e" });
  const result = await analysePart(dir);
  assert.deepEqual(result.wrappers, []);
  assert.equal(result.items[0].destination, "Mods/tech/AirPack");
});

test("files that lie flat in the archive make one mod named after the archive", async () => {
  const dir = makeTree({ "entry.lua": "e", "Textures/a.png": "t" });
  const result = await analysePart(dir, { fallbackName: "FromArchiveName" });
  assert.deepEqual(result.items.map((i) => [i.source, i.destination]), [["", "Mods/tech/FromArchiveName"]]);
});

test("a livery folder needs its unit chosen, loose files and unknown folders are listed", async () => {
  const dir = makeTree({ "Skin/description.lua": "d", "readme.txt": "r", "Docs/manual.pdf": "m", "AirPack/entry.lua": "e" });
  const result = await analysePart(dir);
  const byName = Object.fromEntries(result.items.map((i) => [i.name, i]));
  assert.equal(byName.Skin.kind, "livery");
  assert.equal(byName.Skin.destination, "Liveries/<unit>/Skin");
  assert.equal(validateDestination(byName.Skin.destination) !== null, true, "the placeholder is refused until the unit is typed");
  assert.deepEqual(result.loose.map((l) => l.source).sort(), ["Docs", "readme.txt"]);
});

test("a package that writes into Config or Logs is flagged, not placed", async () => {
  const dir = makeTree({ "Mods/tech/A/entry.lua": "e", "Config/options.lua": "o", "logs/x.log": "l" });
  const result = await analysePart(dir);
  assert.deepEqual(result.forbidden.sort(), ["Config", "logs"]);
  assert.deepEqual(result.items.map((i) => i.source), ["Mods"]);
});

test("an archive that holds a link is refused", async () => {
  const dir = makeTree({ "AirPack/entry.lua": "e" });
  fs.symlinkSync(os.tmpdir(), path.join(dir, "AirPack", "evil"));
  const result = await analysePart(dir);
  assert.equal(result.ok, false);
  assert.match(result.error, /AirPack\/evil/);
});

test("destinations must be plain relative folder names outside the forbidden folders", () => {
  assert.equal(validateDestination("Mods/tech/Name"), null);
  assert.equal(validateDestination("Liveries/F-16C/Skin"), null);
  for (const bad of ["", "  ", "../x", "Mods/../../x", "/abs", "C:/x", "Mods\\x", "Config/x", "config", "_mod-library/x", "Mods//x", "Liveries/<unit>/Skin", undefined, 5]) {
    assert.notEqual(validateDestination(bad), null, String(bad));
  }
});

test("confirmed items are moved into one version, nothing is left in the part", async () => {
  const dir = makeTree({ "wrapper/AirPack/entry.lua": "e", "wrapper/AirPack/sub/a.lua": "a" });
  const analysis = await analysePart(dir);
  const plan = await planCommit([{ dir, rootRel: analysis.rootRel, items: analysis.items }]);
  assert.equal(plan.ok, true);
  const version = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mod-version-")), "1");
  assert.equal((await commitParts(plan, version)).ok, true);
  assert.equal(read(version, "Mods/tech/AirPack/entry.lua"), "e");
  assert.equal(read(version, "Mods/tech/AirPack/sub/a.lua"), "a");
  assert.equal(exists(dir, "wrapper/AirPack"), false);
});

test("two parts of one mod merge into the same folders, like Mods and CoreMods of a helicopter", async () => {
  const modsPart = makeTree({ "Mods/tech/HeliTools/entry.lua": "t" });
  const corePart = makeTree({ "CoreMods/aircraft/Heli/entry.lua": "h", "CoreMods/aircraft/Heli/Cockpit/a.lua": "c" });
  const parts = [];
  for (const dir of [modsPart, corePart]) {
    const a = await analysePart(dir);
    parts.push({ dir, rootRel: a.rootRel, items: a.items });
  }
  const plan = await planCommit(parts);
  assert.equal(plan.ok, true);
  const version = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mod-version-")), "1");
  assert.equal((await commitParts(plan, version)).ok, true);
  assert.equal(read(version, "Mods/tech/HeliTools/entry.lua"), "t");
  assert.equal(read(version, "CoreMods/aircraft/Heli/Cockpit/a.lua"), "c");
});

test("parts that share a folder merge, parts that share a file are refused naming it", async () => {
  const one = makeTree({ "Mods/tech/Shared/a.lua": "1" });
  const two = makeTree({ "Mods/tech/Shared/b.lua": "2" });
  const clash = makeTree({ "Mods/tech/Shared/a.lua": "3" });
  const build = async (dirs) => {
    const parts = [];
    for (const dir of dirs) {
      const a = await analysePart(dir);
      parts.push({ dir, rootRel: a.rootRel, items: a.items });
    }
    return planCommit(parts);
  };
  const merged = await build([one, two]);
  assert.equal(merged.ok, true);
  const version = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mod-version-")), "1");
  assert.equal((await commitParts(merged, version)).ok, true);
  assert.equal(read(version, "Mods/tech/Shared/a.lua"), "1");
  assert.equal(read(version, "Mods/tech/Shared/b.lua"), "2");
  const refused = await build([makeTree({ "Mods/tech/Shared/a.lua": "1" }), clash]);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /Mods\/tech\/Shared\/a\.lua/);
});

test("a changed destination is used, and a bad one stops the plan", async () => {
  const dir = makeTree({ "AirPack/entry.lua": "e" });
  const a = await analysePart(dir);
  const moved = await planCommit([{ dir, rootRel: a.rootRel, items: [{ source: "AirPack", destination: "CoreMods/tech/AirPack" }] }]);
  assert.equal(moved.ok, true);
  const version = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mod-version-")), "1");
  await commitParts(moved, version);
  assert.equal(exists(version, "CoreMods/tech/AirPack/entry.lua"), true);
  const dir2 = makeTree({ "AirPack/entry.lua": "e" });
  const bad = await planCommit([{ dir: dir2, rootRel: "", items: [{ source: "AirPack", destination: "Config/AirPack" }] }]);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /may not be placed in Config/);
});

test("a failing commit leaves no half version behind", async () => {
  const dir = makeTree({ "AirPack/entry.lua": "e" });
  const a = await analysePart(dir);
  const plan = await planCommit([{ dir, rootRel: a.rootRel, items: a.items }]);
  // the source vanishes between the plan and the move
  fs.rmSync(path.join(dir, "AirPack"), { recursive: true });
  const version = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mod-version-")), "1");
  const result = await commitParts(plan, version);
  assert.equal(result.ok, false);
  assert.equal(fs.existsSync(version), false);
});
