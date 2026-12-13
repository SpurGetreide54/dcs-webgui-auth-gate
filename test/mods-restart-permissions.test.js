const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");
const Database = require("better-sqlite3");

// a fresh, unique sqlite path per test, under the os temp dir
function tempSqlitePath(label) {
  return path.join(os.tmpdir(), `auth-gate-test-${label}-${crypto.randomBytes(6).toString("hex")}.sqlite`);
}

// delete a sqlite file and its wal/shm siblings
function cleanupSqlite(sqlitePath) {
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(sqlitePath + suffix, { force: true });
}

test("upgrading an old db adds the mods and restart columns at 0 and keeps every mission grant", () => {
  const sqlitePath = tempSqlitePath("mods-migration");
  try {
    // an access table as it looked before the two columns existed
    const pre = new Database(sqlitePath);
    pre.exec(`
      CREATE TABLE admins (id INTEGER PRIMARY KEY, username TEXT, password_hash TEXT, can_manage_accounts INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE servers (id INTEGER PRIMARY KEY, slug TEXT, name TEXT, instance_name TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE admin_server_access (admin_id INTEGER NOT NULL, server_id INTEGER NOT NULL, can_upload_missions INTEGER NOT NULL DEFAULT 0, can_view_missions INTEGER NOT NULL DEFAULT 0, can_download_missions INTEGER NOT NULL DEFAULT 0, can_delete_missions INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (admin_id, server_id));
    `);
    pre.prepare("INSERT INTO admins (id, username, password_hash, can_manage_accounts) VALUES (1, 'old-site-admin', 'hash', 1)").run();
    pre.prepare("INSERT INTO servers (id, slug, name, instance_name) VALUES (1, 'srv', 'Server', 'inst')").run();
    pre.prepare("INSERT INTO admin_server_access VALUES (1, 1, 1, 1, 1, 1)").run();
    pre.close();

    process.env.SQLITE_PATH = sqlitePath;
    delete require.cache[require.resolve("../src/db")];
    const db = require("../src/db");

    const row = db.prepare("SELECT * FROM admin_server_access WHERE admin_id = 1").get();
    assert.equal(row.can_manage_mods, 0, "nobody gets mods without a grant, not even a site admin with every mission grant");
    assert.equal(row.can_restart, 0, "nobody gets restart without a grant");
    assert.equal(row.can_delete_missions, 1, "the mission grants must stay as they were");
    // the invite table gets the same two columns
    const inviteColumns = db.prepare("PRAGMA table_info(invite_server_access)").all().map((c) => c.name);
    assert.ok(inviteColumns.includes("can_manage_mods") && inviteColumns.includes("can_restart"));

    // loading the migration a second time must change nothing
    delete require.cache[require.resolve("../src/db")];
    db.close();
    const again = require("../src/db");
    assert.equal(again.prepare("SELECT can_manage_mods FROM admin_server_access WHERE admin_id = 1").get().can_manage_mods, 0);
    again.close();
  } finally {
    cleanupSqlite(sqlitePath);
  }
});

test("mods and restart are their own permissions, and any-mission ignores them", () => {
  const sqlitePath = tempSqlitePath("mods-permissions");
  try {
    process.env.SQLITE_PATH = sqlitePath;
    delete require.cache[require.resolve("../src/db")];
    delete require.cache[require.resolve("../src/servers")];
    const db = require("../src/db");
    const serversDb = require("../src/servers");

    const admin = db.prepare("INSERT INTO admins (username, password_hash) VALUES ('restarter', 'x')").run().lastInsertRowid;
    const server = db.prepare("INSERT INTO servers (slug, name, instance_name) VALUES ('s', 'S', 'i')").run().lastInsertRowid;

    // restart alone: it opens the restart check and nothing else
    serversDb.setPermission(admin, server, "restart", true);
    assert.equal(serversDb.hasPermission(admin, server, "restart"), true);
    assert.equal(serversDb.hasPermission(admin, server, "mods"), false);
    assert.equal(serversDb.hasPermission(admin, server, "any-mission"), false, "a restart grant must not open the missions pages");
    assert.equal(serversDb.hasPermission(admin, server, "access"), true, "granting a cell creates the access row");

    // mods alone, set through setAccess, which replaces the whole set
    serversDb.setAccess(admin, server, { canManageMods: true });
    assert.equal(serversDb.hasPermission(admin, server, "mods"), true);
    assert.equal(serversDb.hasPermission(admin, server, "restart"), false, "setAccess replaces the whole set");
    assert.equal(serversDb.hasPermission(admin, server, "any-mission"), false);

    // a mission grant still opens any-mission, and the list carries both new columns
    serversDb.setPermission(admin, server, "view", true);
    assert.equal(serversDb.hasPermission(admin, server, "any-mission"), true);
    const listed = serversDb.getAccessibleServers(admin)[0];
    assert.equal(listed.can_manage_mods, 1);
    assert.equal(listed.can_restart, 0);
    const batched = serversDb.getAccessibleServersBatch([admin]).get(admin)[0];
    assert.equal(batched.can_manage_mods, 1);
    assert.equal(batched.can_restart, 0);

    // toggling one cell leaves the others alone
    serversDb.setPermission(admin, server, "restart", true);
    serversDb.setPermission(admin, server, "mods", false);
    assert.equal(serversDb.hasPermission(admin, server, "view"), true);
    assert.equal(serversDb.hasPermission(admin, server, "restart"), true);
    assert.equal(serversDb.hasPermission(admin, server, "mods"), false);

    // an unknown name still throws
    assert.throws(() => serversDb.hasPermission(admin, server, "reboot"), /Unknown permission/);
    db.close();
  } finally {
    cleanupSqlite(sqlitePath);
  }
});
