const test = require("node:test");
const assert = require("node:assert/strict");
const { typeOfPath, kindLabel } = require("../src/modType");

test("the type of a path is its group, a livery is a livery", () => {
  assert.equal(typeOfPath("Mods/tech/AirRacePylons"), "tech");
  assert.equal(typeOfPath("CoreMods/aircraft/BO105"), "aircraft");
  assert.equal(typeOfPath("Mods/terrains/Falklands"), "terrain");
  assert.equal(typeOfPath("Mods/services/Tool"), "service");
  assert.equal(typeOfPath("Mods/campaigns/C"), "campaign");
  assert.equal(typeOfPath("Liveries/F-16C/Blue"), "livery");
  // case: a group the list does not know is shown as it is
  assert.equal(typeOfPath("Mods/weird/X"), "weird");
  // case: a path with no group gives the plain word
  assert.equal(typeOfPath("Mods"), "mod");
  assert.equal(typeOfPath(""), "mod");
  assert.equal(typeOfPath("mods/TECH/X/"), "tech");
});

test("a row shows the type of its destination, a structure row the types inside it", () => {
  assert.equal(kindLabel({ kind: "mod" }, "Mods/aircraft/X"), "aircraft");
  assert.equal(kindLabel({ kind: "livery" }, "Liveries/<unit>/Blue"), "livery");
  // case: a destination with no group falls back to the package kind
  assert.equal(kindLabel({ kind: "mod" }, "Somewhere/X"), "mod");
  const structure = { kind: "structure", source: "Mods", contains: [{ path: "Mods/tech/A" }, { path: "Mods/aircraft/B" }, { path: "Mods/tech/C" }] };
  assert.equal(kindLabel(structure, "Mods"), "tech, aircraft");
  assert.equal(kindLabel(structure, "CoreMods"), "tech, aircraft");
  assert.equal(kindLabel({ kind: "structure", source: "Scripts", contains: [] }, "Scripts"), "files");
});
