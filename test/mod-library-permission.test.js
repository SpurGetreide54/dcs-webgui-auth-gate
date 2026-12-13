const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");

const tag = crypto.randomBytes(6).toString("hex");
const sqlitePath = path.join(os.tmpdir(), `auth-gate-test-libperm-${tag}.sqlite`);
const logPath = path.join(os.tmpdir(), `auth-gate-test-libperm-log-${tag}.log`);

let app, db, auth, server, base;

// makes an admin with a session and returns its cookie and id
function makeAdmin(username, { site = false, library = false } = {}) {
  const id = db
    .prepare("INSERT INTO admins (username, password_hash, can_manage_accounts, can_manage_mod_library) VALUES (?, 'x', ?, ?)")
    .run(username, site ? 1 : 0, library ? 1 : 0).lastInsertRowid;
  return { id, cookie: `dcs_session=${auth.createSession(id)}` };
}

const formHeaders = (cookie) => ({ Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" });
const post = (url, body, cookie) => fetch(`${base}${url}`, { method: "POST", headers: formHeaders(cookie), body, redirect: "manual" });
const libraryFlag = (username) => db.prepare("SELECT can_manage_mod_library AS v FROM admins WHERE username = ?").get(username).v;

test.before(async () => {
  process.env.SQLITE_PATH = sqlitePath;
  process.env.COOKIE_SECURE = "false";
  process.env.AUTH_GATE_LOG_PATH = logPath;
  process.env.ACTIVE_SLOT_PATH = path.join(os.tmpdir(), `auth-gate-test-libperm-slot-${tag}`);
  app = require("../src/server");
  db = require("../src/db");
  auth = require("../src/auth");
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.on("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(sqlitePath + suffix, { force: true });
  for (const suffix of ["", ".1"]) fs.rmSync(logPath + suffix, { force: true });
});

test("a new column starts at zero for accounts and invites", () => {
  const admin = makeAdmin("libperm-default");
  assert.equal(libraryFlag("libperm-default"), 0);
  assert.equal(db.prepare("SELECT can_manage_mod_library AS v FROM admins WHERE id = ?").get(admin.id).v, 0);
  const columns = db.prepare("PRAGMA table_info(invites)").all().map((c) => c.name);
  assert.ok(columns.includes("can_manage_mod_library"));
});

test("a site admin can give and take the library permission on an account", async () => {
  const site = makeAdmin("libperm-site", { site: true });
  const res = await post("/admin/accounts", "username=libperm-made&password=a-long-enough-password-123&can_manage_mod_library=on", site.cookie);
  assert.equal(res.status, 302);
  assert.equal(libraryFlag("libperm-made"), 1);
  const id = db.prepare("SELECT id FROM admins WHERE username = 'libperm-made'").get().id;
  await post(`/admin/accounts/${id}`, "", site.cookie);
  assert.equal(libraryFlag("libperm-made"), 0);
  await post(`/admin/accounts/${id}`, "can_manage_mod_library=on", site.cookie);
  assert.equal(libraryFlag("libperm-made"), 1);
});

test("an invite carries the library permission to the new account", async () => {
  const site = makeAdmin("libperm-invite-site", { site: true });
  await post("/admin/accounts/invite", "can_manage_mod_library=on", site.cookie);
  const invite = db.prepare("SELECT * FROM invites ORDER BY id DESC LIMIT 1").get();
  assert.equal(invite.can_manage_mod_library, 1);
  // toggled on the pending invite
  await post(`/admin/accounts/invites/${invite.id}`, "", site.cookie);
  assert.equal(db.prepare("SELECT can_manage_mod_library AS v FROM invites WHERE id = ?").get(invite.id).v, 0);
  await post(`/admin/accounts/invites/${invite.id}`, "can_manage_mod_library=on", site.cookie);
  assert.equal(db.prepare("SELECT can_manage_mod_library AS v FROM invites WHERE id = ?").get(invite.id).v, 1);
});

test("the accounts page has a column for it, and the middleware refuses others", async () => {
  const site = makeAdmin("libperm-page-site", { site: true });
  const page = await (await fetch(`${base}/admin/accounts`, { headers: { Cookie: site.cookie } })).text();
  assert.match(page, /<th>Mod library<\/th>/);
  assert.match(page, /name="can_manage_mod_library"/);
  const plain = { admin: { can_manage_mod_library: 0 } };
  let status = null;
  auth.requireModLibraryManager(plain, { status(code) { status = code; return { send() {} }; } }, () => {});
  assert.equal(status, 403);
  let passed = false;
  auth.requireModLibraryManager({ admin: { can_manage_mod_library: 1 } }, {}, () => { passed = true; });
  assert.equal(passed, true);
});
