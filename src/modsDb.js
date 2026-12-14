// which library mods each server may use, kept in the gate's database
// the agent holds the files and what is on, the gate holds who may switch what

const db = require("./db");

// the mod ids assigned to one server, in a stable order
function getAssignedModIds(serverId) {
  return db
    .prepare("SELECT mod_id FROM server_mods WHERE server_id = ? ORDER BY mod_id")
    .all(serverId)
    .map((row) => row.mod_id);
}

// assigns or unassigns one mod for one server
function setAssigned(serverId, modId, assigned) {
  if (assigned) db.prepare("INSERT OR IGNORE INTO server_mods (server_id, mod_id) VALUES (?, ?)").run(serverId, modId);
  else db.prepare("DELETE FROM server_mods WHERE server_id = ? AND mod_id = ?").run(serverId, modId);
}

// every assignment as a map of mod id to the set of server ids
function getAssignmentsByMod() {
  const byMod = new Map();
  for (const row of db.prepare("SELECT server_id, mod_id FROM server_mods").all()) {
    if (!byMod.has(row.mod_id)) byMod.set(row.mod_id, new Set());
    byMod.get(row.mod_id).add(row.server_id);
  }
  return byMod;
}

// drops every assignment of a mod, after it left the library
function removeMod(modId) {
  db.prepare("DELETE FROM server_mods WHERE mod_id = ?").run(modId);
}

// hands every assignment of one mod to another, after the first was merged into the second
function moveAssignments(fromModId, toModId) {
  db.prepare("INSERT OR IGNORE INTO server_mods (server_id, mod_id) SELECT server_id, ? FROM server_mods WHERE mod_id = ?").run(toModId, fromModId);
  db.prepare("DELETE FROM server_mods WHERE mod_id = ?").run(fromModId);
}

module.exports = { getAssignedModIds, setAssigned, getAssignmentsByMod, removeMod, moveAssignments };
