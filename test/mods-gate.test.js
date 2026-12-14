const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");
const fsp = require("node:fs/promises");
const { mock } = require("node:test");

// the real agent runs in this process on a temp saved games folder, the gate talks to it
const tag = crypto.randomBytes(6).toString("hex");
const savedGames = fs.mkdtempSync(path.join(os.tmpdir(), `mods-gate-sg-${tag}-`));
const AGENT_TOKEN = "mods-gate-agent-token";
process.env.AGENT_PORT = "0";
process.env.MISSION_AGENT_TOKEN = AGENT_TOKEN;
process.env.DCS_SAVED_GAMES_ROOT = savedGames;
process.env.AGENT_LOG_FILE = path.join(os.tmpdir(), `mods-gate-agent-${tag}.log`);
const sqlitePath = path.join(os.tmpdir(), `auth-gate-test-mods-${tag}.sqlite`);
const logPath = path.join(os.tmpdir(), `auth-gate-test-mods-log-${tag}.log`);
// the agent loads the state paths too, so they are set before it is required
process.env.SQLITE_PATH = sqlitePath;
process.env.AUTH_GATE_LOG_PATH = logPath;
process.env.ACTIVE_SLOT_PATH = path.join(os.tmpdir(), `auth-gate-test-mods-slot-${tag}`);
process.env.COOKIE_SECURE = "false";

let agentServer, gateServer, base, db, auth, serversDb, modsDb;

// makes an admin with a session and returns its cookie and id
function makeAdmin(username, { library = false, site = false } = {}) {
  const id = db
    .prepare("INSERT INTO admins (username, password_hash, can_manage_accounts, can_manage_mod_library) VALUES (?, 'x', ?, ?)")
    .run(username, site ? 1 : 0, library ? 1 : 0).lastInsertRowid;
  return { id, cookie: `dcs_session=${auth.createSession(id)}` };
}

const get = (url, cookie) => fetch(`${base}${url}`, { headers: { Cookie: cookie }, redirect: "manual" });

// posts a form and returns the status and the page after the redirect, flash included
async function postForm(url, fields, cookie) {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) for (const v of [].concat(value)) body.append(key, v);
  const res = await fetch(`${base}${url}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie },
    body,
    redirect: "manual",
  });
  if (res.status !== 302) return { res, text: await res.text() };
  const flashCookie = (res.headers.get("set-cookie") || "").split(";")[0];
  const follow = await fetch(new URL(res.headers.get("location"), base), { headers: { Cookie: [cookie, flashCookie].filter(Boolean).join("; ") } });
  return { res, text: await follow.text() };
}

// follows the redirect of a get and returns the page after it, flash included
async function postFollow(url, cookie) {
  const res = await fetch(`${base}${url}`, { headers: { Cookie: cookie }, redirect: "manual" });
  if (res.status !== 302) return `status ${res.status}`;
  const flashCookie = (res.headers.get("set-cookie") || "").split(";")[0];
  const follow = await fetch(new URL(res.headers.get("location"), base), { headers: { Cookie: [cookie, flashCookie].filter(Boolean).join("; ") } });
  return follow.text();
}

// puts files into one library version
function addVersion(modId, version, files) {
  const dir = path.join(savedGames, "_mod-library", modId, "versions", version);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
}

const serverId = (slug) => serversDb.getServerBySlug(slug).id;
const linkPath = (instance, ...parts) => path.join(savedGames, instance, ...parts);

test.before(async () => {
  const agentApp = require("../src/agent");
  agentServer = agentApp.listen(0, "127.0.0.1");
  await new Promise((resolve) => agentServer.on("listening", resolve));

  process.env.MISSION_AGENT_URL = `http://127.0.0.1:${agentServer.address().port}`;
  const app = require("../src/server");
  db = require("../src/db");
  auth = require("../src/auth");
  serversDb = require("../src/servers");
  modsDb = require("../src/modsDb");
  gateServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => gateServer.on("listening", resolve));
  base = `http://127.0.0.1:${gateServer.address().port}`;

  for (const [slug, name, instance] of [["one", "Server One", "Inst_One"], ["two", "Server Two", "Inst_Two"]]) {
    db.prepare("INSERT INTO servers (slug, name, instance_name) VALUES (?, ?, ?)").run(slug, name, instance);
    fs.mkdirSync(path.join(savedGames, instance, "Config"), { recursive: true });
  }
});

test.after(async () => {
  await new Promise((resolve) => gateServer.close(resolve));
  await new Promise((resolve) => agentServer.close(resolve));
  db.close();
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(sqlitePath + suffix, { force: true });
  fs.rmSync(savedGames, { recursive: true, force: true });
  for (const file of [logPath, process.env.AGENT_LOG_FILE]) fs.rmSync(file, { force: true });
});

test("the library page needs the library permission, a site admin does not get it by default", async () => {
  const plain = makeAdmin("lib-plain");
  const site = makeAdmin("lib-site", { site: true });
  const lib = makeAdmin("lib-lib", { library: true });
  assert.equal((await get("/admin/mods", plain.cookie)).status, 403);
  assert.equal((await get("/admin/mods", site.cookie)).status, 403);
  assert.equal((await get("/admin/mods", lib.cookie)).status, 200);
  assert.doesNotMatch(await (await get("/", plain.cookie)).text(), /Mod library/);
  assert.match(await (await get("/", lib.cookie)).text(), /href="\/admin\/mods"/);
});

test("a server's mods page needs the mods permission on that server", async () => {
  const noPerm = makeAdmin("mods-none");
  const other = makeAdmin("mods-other");
  const holder = makeAdmin("mods-holder");
  serversDb.setPermission(noPerm.id, serverId("one"), "access", true);
  serversDb.setPermission(other.id, serverId("two"), "mods", true);
  serversDb.setPermission(holder.id, serverId("one"), "mods", true);
  assert.equal((await get("/s/one/mods", noPerm.cookie)).status, 403);
  assert.equal((await get("/s/one/mods", other.cookie)).status, 403);
  assert.equal((await get("/s/one/mods", holder.cookie)).status, 200);
  // the post routes are guarded the same way
  const res = await fetch(`${base}/s/one/mods/enable`, { method: "POST", headers: { Cookie: other.cookie, "Content-Type": "application/x-www-form-urlencoded" }, body: "mod_id=x&version=1", redirect: "manual" });
  assert.equal(res.status, 403);
  // the dashboard shows the Mods link to the holder only
  assert.match(await (await get("/", holder.cookie)).text(), /href="\/s\/one\/mods"/);
  assert.doesNotMatch(await (await get("/", noPerm.cookie)).text(), /\/s\/one\/mods/);
});

test("a mod can only be switched on after the library admin assigned it", async () => {
  const lib = makeAdmin("flow-lib", { library: true });
  const holder = makeAdmin("flow-holder");
  serversDb.setPermission(holder.id, serverId("one"), "mods", true);
  addVersion("flowmod", "1", { "Mods/tech/Flow/a.lua": "one" });
  addVersion("flowmod", "2", { "Mods/tech/Flow/a.lua": "two" });

  // not assigned: refused, nothing linked
  let out = await postForm("/s/one/mods/enable", { mod_id: "flowmod", version: "1" }, holder.cookie);
  assert.match(out.text, /not assigned to this server/);
  assert.equal(fs.existsSync(linkPath("Inst_One", "Mods")), false);

  // the library admin assigns it to server one
  out = await postForm("/admin/mods/flowmod/assign", { server: String(serverId("one")) }, lib.cookie);
  assert.match(out.text, /Servers saved/);
  assert.deepEqual(modsDb.getAssignedModIds(serverId("one")), ["flowmod"]);
  assert.match(await (await get("/s/one/mods", holder.cookie)).text(), /Flow|flowmod/);
  // another server still does not see it
  assert.equal(modsDb.getAssignedModIds(serverId("two")).length, 0);

  out = await postForm("/s/one/mods/enable", { mod_id: "flowmod", version: "1" }, holder.cookie);
  assert.match(out.text, /flowmod is on, version 1/);
  assert.equal(fs.lstatSync(linkPath("Inst_One", "Mods", "tech", "Flow")).isSymbolicLink(), true);
  assert.match(out.text, /On, version 1/);

  // another version
  out = await postForm("/s/one/mods/enable", { mod_id: "flowmod", version: "2" }, holder.cookie);
  assert.match(out.text, /version 2/);
  assert.equal(fs.readFileSync(linkPath("Inst_One", "Mods", "tech", "Flow", "a.lua"), "utf8"), "two");

  // the library page shows where it is on and refuses deleting a version in use
  const libPage = await (await get("/admin/mods", lib.cookie)).text();
  assert.match(libPage, /Server One/);
  out = await postForm("/admin/mods/flowmod/versions/2/delete", {}, lib.cookie);
  assert.match(out.text, /Switch it off there first/);

  // switch off
  out = await postForm("/s/one/mods/disable", { mod_id: "flowmod" }, holder.cookie);
  assert.match(out.text, /flowmod is off/);
  assert.equal(fs.existsSync(linkPath("Inst_One", "Mods")), false);
});

test("a library admin taking a server off the list switches the mod off there", async () => {
  const lib = makeAdmin("unassign-lib", { library: true });
  const holder = makeAdmin("unassign-holder");
  serversDb.setPermission(holder.id, serverId("two"), "mods", true);
  addVersion("dropmod", "1", { "Mods/tech/Drop/a.lua": "a" });
  await postForm("/admin/mods/dropmod/assign", { server: String(serverId("two")) }, lib.cookie);
  await postForm("/s/two/mods/enable", { mod_id: "dropmod", version: "1" }, holder.cookie);
  assert.equal(fs.existsSync(linkPath("Inst_Two", "Mods", "tech", "Drop")), true);
  const out = await postForm("/admin/mods/dropmod/assign", {}, lib.cookie);
  assert.match(out.text, /Servers saved/);
  assert.equal(fs.existsSync(linkPath("Inst_Two", "Mods")), false);
  assert.equal(modsDb.getAssignedModIds(serverId("two")).length, 0);
});

test("remove switches a mod off and unassigns it", async () => {
  const lib = makeAdmin("remove-lib", { library: true });
  const holder = makeAdmin("remove-holder");
  serversDb.setPermission(holder.id, serverId("one"), "mods", true);
  addVersion("rmmod", "1", { "Mods/tech/Rm/a.lua": "a" });
  await postForm("/admin/mods/rmmod/assign", { server: String(serverId("one")) }, lib.cookie);
  await postForm("/s/one/mods/enable", { mod_id: "rmmod", version: "1" }, holder.cookie);
  // the page asks before it removes
  assert.match(await (await get("/s/one/mods", holder.cookie)).text(), /onsubmit="return confirm\(/);
  const out = await postForm("/s/one/mods/remove", { mod_id: "rmmod" }, holder.cookie);
  assert.match(out.text, /rmmod was switched off and removed from this server/);
  assert.match(out.text, /still in the library/);
  assert.equal(fs.existsSync(linkPath("Inst_One", "Mods", "tech", "Rm")), false);
  assert.equal(modsDb.getAssignedModIds(serverId("one")).includes("rmmod"), false);
});

test("a folder installed by hand is moved into the library and assigned to the server", async () => {
  const holder = makeAdmin("adopt-holder");
  serversDb.setPermission(holder.id, serverId("two"), "mods", true);
  fs.mkdirSync(linkPath("Inst_Two", "Mods", "tech", "Hand Made"), { recursive: true });
  fs.writeFileSync(linkPath("Inst_Two", "Mods", "tech", "Hand Made", "x.lua"), "x");
  const page = await (await get("/s/two/mods", holder.cookie)).text();
  assert.match(page, /Installed by hand/);
  assert.match(page, /Mods\/tech\/Hand Made/);
  const out = await postForm("/s/two/mods/adopt", { rel: "Mods/tech/Hand Made", mod_id: "Hand_Made" }, holder.cookie);
  assert.match(out.text, /in the library as Hand_Made/);
  assert.deepEqual(modsDb.getAssignedModIds(serverId("two")), ["Hand_Made"]);
  assert.equal(fs.lstatSync(linkPath("Inst_Two", "Mods", "tech", "Hand Made")).isSymbolicLink(), true);
  assert.match(out.text, /On, version 1/);
});

// makes the rename of one folder fail like windows does for a folder the server holds open
function lockFolder(folder) {
  const original = fsp.rename;
  const lock = { locked: true };
  mock.method(fsp, "rename", async (from, to) => {
    if (lock.locked && path.resolve(from) === path.resolve(folder)) throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    return original(from, to);
  });
  lock.restore = () => fsp.rename.mock.restore();
  return lock;
}

test("a folder the server holds is staged, waits on the page, and moves with Try now", async () => {
  const holder = makeAdmin("staged-holder");
  serversDb.setPermission(holder.id, serverId("two"), "mods", true);
  const folder = linkPath("Inst_Two", "Mods", "aircraft", "BO105");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "x.lua"), "x");
  const lock = lockFolder(folder);
  try {
    const out = await postForm("/s/two/mods/adopt", { rel: "Mods/aircraft/BO105", mod_id: "BO105" }, holder.cookie);
    assert.match(out.text, /is in use by the running server/);
    assert.match(out.text, /Waiting for the next restart/);
    assert.match(out.text, /<td>BO105<\/td>/);
    assert.doesNotMatch(out.text, /Assigned, but no longer in the library/, "a waiting folder is not a missing mod");
    assert.doesNotMatch(out.text, /<h2>Installed by hand<\/h2>/, "it is no longer listed as hand-installed");
    assert.ok(modsDb.getAssignedModIds(serverId("two")).includes("BO105"));
    assert.equal(fs.lstatSync(folder).isSymbolicLink(), false);
    // case: Try now while the server still holds it
    let again = await postForm("/s/two/mods/pending/apply", {}, holder.cookie);
    assert.match(again.text, /Nothing moved. The server still holds the folders/);
    // case: the server is stopped, Try now moves it
    lock.locked = false;
    again = await postForm("/s/two/mods/pending/apply", {}, holder.cookie);
    assert.match(again.text, /1 folder\(s\) moved into the library/);
    assert.doesNotMatch(again.text, /Waiting for the next restart/);
    assert.match(again.text, /On, version 1/);
    // case: nothing waits any more
    again = await postForm("/s/two/mods/pending/apply", {}, holder.cookie);
    assert.match(again.text, /Nothing was waiting/);
  } finally {
    lock.restore();
  }
  assert.equal(fs.lstatSync(folder).isSymbolicLink(), true);
});

test("cancelling a waiting folder clears its assignment and leaves the folder", async () => {
  const holder = makeAdmin("cancel-holder");
  serversDb.setPermission(holder.id, serverId("one"), "mods", true);
  const folder = linkPath("Inst_One", "CoreMods", "aircraft", "BO105");
  fs.mkdirSync(folder, { recursive: true });
  const lock = lockFolder(folder);
  try {
    await postForm("/s/one/mods/adopt", { rel: "CoreMods/aircraft/BO105", mod_id: "BO105_core" }, holder.cookie);
  } finally {
    lock.restore();
  }
  assert.ok(modsDb.getAssignedModIds(serverId("one")).includes("BO105_core"));
  const out = await postForm("/s/one/mods/pending/cancel", { rel: "CoreMods/aircraft/BO105" }, holder.cookie);
  assert.match(out.text, /no longer waits for a restart/);
  assert.doesNotMatch(out.text, /Waiting for the next restart/);
  assert.equal(modsDb.getAssignedModIds(serverId("one")).includes("BO105_core"), false);
  assert.equal(fs.existsSync(folder), true);
  assert.match(out.text, /CoreMods\/aircraft\/BO105/, "it is listed as hand-installed again");
  // case: a second cancel finds nothing
  assert.match((await postForm("/s/one/mods/pending/cancel", { rel: "CoreMods/aircraft/BO105" }, holder.cookie)).text, /is not waiting for a restart/);
  assert.match((await postForm("/s/one/mods/pending/cancel", {}, holder.cookie)).text, /not valid/);
});

test("two ticked folders move into the library as one mod through the page", async () => {
  const holder = makeAdmin("several-holder");
  serversDb.setPermission(holder.id, serverId("one"), "mods", true);
  for (const rel of ["Mods/aircraft/Pair", "CoreMods/aircraft/Pair"]) {
    fs.mkdirSync(linkPath("Inst_One", ...rel.split("/")), { recursive: true });
    fs.writeFileSync(linkPath("Inst_One", ...rel.split("/"), "x.lua"), rel);
  }
  const page = await (await get("/s/one/mods", holder.cookie)).text();
  assert.match(page, /<input type="checkbox" name="rel" value="Mods\/aircraft\/Pair" form="adopt-several"/);
  assert.match(page, /<form id="adopt-several"/);
  const out = await postForm("/s/one/mods/adopt", { rel: ["Mods/aircraft/Pair", "CoreMods/aircraft/Pair"], mod_id: "Pair" }, holder.cookie);
  assert.match(out.text, /Mods\/aircraft\/Pair, CoreMods\/aircraft\/Pair is in the library as Pair/);
  assert.ok(modsDb.getAssignedModIds(serverId("one")).includes("Pair"));
  assert.equal(fs.lstatSync(linkPath("Inst_One", "CoreMods", "aircraft", "Pair")).isSymbolicLink(), true);
  assert.doesNotMatch(out.text, /<form id="adopt-several"/, "nothing is left to tick");
  // case: a single folder still moves with the row button
  fs.mkdirSync(linkPath("Inst_One", "Mods", "tech", "Solo"), { recursive: true });
  const solo = await postForm("/s/one/mods/adopt", { rel: "Mods/tech/Solo", mod_id: "Solo" }, holder.cookie);
  assert.match(solo.text, /in the library as Solo/);
  // case: no folder ticked
  assert.match((await postForm("/s/one/mods/adopt", { mod_id: "x" }, holder.cookie)).text, /not valid/);
});

test("the waiting section escapes what the agent reports and offers the restart link only to a restarter", () => {
  const modViews = require("../src/modViews");
  const base = { admin: { username: "a", can_manage_mod_library: 0 }, server: { slug: "one", name: "One" }, mods: [], missing: [], handInstalled: [] };
  const pending = [{ rels: ["Mods/a/<b>", "CoreMods/a/<b>"], modId: "x", version: "1", lastError: '<img src=x onerror="1">' }];
  const html = modViews.serverModsPage({ ...base, pending, canRestart: false });
  assert.match(html, /Waiting for the next restart/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /Mods\/a\/&lt;b&gt;<br>CoreMods\/a\/&lt;b&gt;/, "every folder of the move is listed");
  assert.match(html, /&lt;img src=x/);
  assert.doesNotMatch(html, /Open the restart page/);
  assert.match(modViews.serverModsPage({ ...base, pending, canRestart: true }), /Open the restart page/);
  // case: nothing waits, no section
  assert.doesNotMatch(modViews.serverModsPage({ ...base, pending: [] }), /Waiting for the next restart/);
});

test("the pending routes need the mods permission of that server", async () => {
  const none = makeAdmin("pending-none");
  const other = makeAdmin("pending-other");
  serversDb.setPermission(other.id, serverId("two"), "mods", true);
  for (const url of ["/s/one/mods/pending/apply", "/s/one/mods/pending/cancel"]) {
    assert.equal((await postForm(url, { rel: "Mods/a/b" }, none.cookie)).res.status, 403, url);
    assert.equal((await postForm(url, { rel: "Mods/a/b" }, other.cookie)).res.status, 403, url);
  }
});

test("the library page renames a mod and keeps its id, and only the library permission may", async () => {
  const lib = makeAdmin("rename-lib", { library: true });
  const plain = makeAdmin("rename-plain");
  addVersion("renmod", "1", { "Mods/tech/Ren/a.lua": "a" });
  assert.match(await (await get("/admin/mods?edit=renmod", lib.cookie)).text(), /action="\/admin\/mods\/renmod\/rename"/);
  const out = await postForm("/admin/mods/renmod/rename", { name: "A <b>fine</b> name" }, lib.cookie);
  assert.match(out.text, /renmod is now called A &lt;b&gt;fine&lt;\/b&gt; name/);
  assert.doesNotMatch(out.text, /<b>fine<\/b>/);
  assert.match(out.text, /<span class="hint">renmod<\/span>/, "the id is unchanged");
  assert.match((await postForm("/admin/mods/renmod/rename", { name: "" }, lib.cookie)).text, /needs 1 to 100 characters/);
  assert.equal((await postForm("/admin/mods/renmod/rename", { name: "x" }, plain.cookie)).res.status, 403);
  assert.equal((await postForm("/admin/mods/..%2Fx/rename", { name: "x" }, lib.cookie)).res.status, 400);
});

test("merging two library mods moves the assignments and shows the form only with another mod", async () => {
  const lib = makeAdmin("merge-lib", { library: true });
  const plain = makeAdmin("merge-plain");
  addVersion("mgate_a", "1", { "Mods/tech/MgA/a.lua": "a" });
  addVersion("mgate_b", "1", { "CoreMods/x/MgB/b.lua": "b" });
  await postForm("/admin/mods/mgate_b/assign", { server: [String(serverId("one")), String(serverId("two"))] }, lib.cookie);
  await postForm("/admin/mods/mgate_a/assign", { server: String(serverId("one")) }, lib.cookie);
  const page = await (await get("/admin/mods?edit=mgate_b", lib.cookie)).text();
  assert.match(page, /action="\/admin\/mods\/mgate_b\/merge"/);
  assert.match(page, /<option value="mgate_a\|1">mgate_a \(mgate_a\) version 1<\/option>/);
  const out = await postForm("/admin/mods/mgate_b/merge", { version: "1", target: "mgate_a|1" }, lib.cookie);
  assert.match(out.text, /mgate_b version 1 is part of mgate_a version 1 now\. mgate_b is gone from the library/);
  assert.equal(fs.existsSync(path.join(savedGames, "_mod-library", "mgate_a", "versions", "1", "CoreMods", "x", "MgB", "b.lua")), true);
  assert.deepEqual(modsDb.getAssignedModIds(serverId("one")).filter((m) => m.startsWith("mgate_")), ["mgate_a"]);
  assert.deepEqual(modsDb.getAssignedModIds(serverId("two")).filter((m) => m.startsWith("mgate_")), ["mgate_a"], "the server that had only the source has the target now");
  // case: a refused merge shows the reason and moves nothing
  addVersion("mgate_c", "1", { "Mods/tech/MgA/a.lua": "same path" });
  const refused = await postForm("/admin/mods/mgate_c/merge", { version: "1", target: "mgate_a|1" }, lib.cookie);
  assert.match(refused.text, /is in both mods\. Nothing was moved/);
  assert.deepEqual(modsDb.getAssignedModIds(serverId("one")).filter((m) => m.startsWith("mgate_")), ["mgate_a"]);
  // case: a bad form, and no permission
  assert.match((await postForm("/admin/mods/mgate_c/merge", { version: "1", target: "nonsense" }, lib.cookie)).text, /Pick a version and the mod/);
  assert.equal((await postForm("/admin/mods/mgate_c/merge", { version: "1", target: "mgate_a|1" }, plain.cookie)).res.status, 403);
  assert.equal((await postForm("/admin/mods/..%2Fx/merge", { version: "1", target: "mgate_a|1" }, lib.cookie)).res.status, 400);
});

test("the library page lists the folders of a version and moves one, and refuses while the version is on", async () => {
  const lib = makeAdmin("folder-lib", { library: true });
  const plain = makeAdmin("folder-plain");
  addVersion("fgate", "1", { "Mods/tech/FGate/a.lua": "a" });
  const page = await (await get("/admin/mods?edit=fgate", lib.cookie)).text();
  assert.match(page, /action="\/admin\/mods\/fgate\/versions\/1\/folder"/);
  assert.match(page, /<input type="hidden" name="from" value="Mods\/tech\/FGate">/);
  assert.match(page, /<input type="text" name="to" value="Mods\/tech\/FGate"/);
  const out = await postForm("/admin/mods/fgate/versions/1/folder", { from: "Mods/tech/FGate", to: " CoreMods/aircraft/FGate " }, lib.cookie);
  assert.match(out.text, /Mods\/tech\/FGate is at CoreMods\/aircraft\/FGate now in fgate version 1/);
  assert.equal(fs.existsSync(path.join(savedGames, "_mod-library", "fgate", "versions", "1", "CoreMods", "aircraft", "FGate", "a.lua")), true);
  // case: a refused move shows the reason
  assert.match((await postForm("/admin/mods/fgate/versions/1/folder", { from: "CoreMods/aircraft/FGate", to: "Config/x/y" }, lib.cookie)).text, /A folder is written like/);
  // case: the version is on for a server, the button is disabled and the agent refuses
  const holder = makeAdmin("folder-holder");
  serversDb.setPermission(holder.id, serverId("one"), "mods", true);
  modsDb.setAssigned(serverId("one"), "fgate", true);
  await postForm("/s/one/mods/enable", { mod_id: "fgate", version: "1" }, holder.cookie);
  assert.match(await (await get("/admin/mods?edit=fgate", lib.cookie)).text(), /<button type="submit" disabled title="Switch it off on every server first">Move folder<\/button>/);
  assert.match((await postForm("/admin/mods/fgate/versions/1/folder", { from: "CoreMods/aircraft/FGate", to: "Mods/tech/FGate" }, lib.cookie)).text, /is on for Inst_One/);
  // case: a bad form, a bad id, and no permission
  assert.match((await postForm("/admin/mods/fgate/versions/1/folder", {}, lib.cookie)).text, /The folder and its new place are needed/);
  assert.equal((await postForm("/admin/mods/..%2Fx/versions/1/folder", { from: "a", to: "b" }, lib.cookie)).res.status, 400);
  assert.equal((await postForm("/admin/mods/fgate/versions/1/folder", { from: "a", to: "b" }, plain.cookie)).res.status, 403);
});

test("the library page reads as a list, and one mod at a time opens in edit mode", async () => {
  const lib = makeAdmin("view-lib", { library: true });
  addVersion("view_a", "1", { "Mods/tech/ViewA/a.lua": "1" });
  addVersion("view_a", "2", { "Mods/aircraft/ViewA/a.lua": "2", "CoreMods/aircraft/ViewA/b.lua": "2" });
  addVersion("view_b", "1", { "Mods/tech/ViewB/b.lua": "b" });
  await postForm("/admin/mods/view_a/assign", { server: String(serverId("one")) }, lib.cookie);
  const read = await (await get("/admin/mods", lib.cookie)).text();
  const card = (html, id) => html.split('<section class="mod-card">').find((c) => c.includes(`<span class="hint">${id}</span>`));
  // case: the read card has the name, the versions, the servers and the newest version's folders, and nothing to change
  const a = card(read, "view_a");
  assert.match(a, /<td>1<\/td>/);
  assert.match(a, /<td>2<\/td>/);
  assert.match(a, /Servers: Server One/);
  assert.match(a, /Installs to: Mods\/aircraft\/ViewA, CoreMods\/aircraft\/ViewA/);
  assert.doesNotMatch(a, /Mods\/tech\/ViewA/, "only the newest version's folders");
  assert.match(a, /<button type="submit" class="neutral">Edit<\/button>/);
  assert.match(a, /<input type="hidden" name="edit" value="view_a">/);
  assert.match(a, /Delete version/);
  assert.doesNotMatch(a, /<input type="text"|name="server"|\/rename|\/merge|\/assign|Delete mod and all versions|Move folder/);
  assert.match(card(read, "view_b"), /Servers: no server/);
  // case: edit mode opens one card, the others stay read-only
  const editing = await (await get("/admin/mods?edit=view_a", lib.cookie)).text();
  const ea = card(editing, "view_a");
  assert.match(ea, /<button type="submit" class="neutral">Done<\/button>/);
  assert.match(ea, /\/admin\/mods\/view_a\/rename/);
  assert.match(ea, /name="server"/);
  assert.match(ea, /Delete mod and all versions/);
  assert.match(ea, /Move folder/);
  assert.match(ea, /<input type="hidden" name="edit" value="1">/, "delete version asks to stay in edit mode");
  assert.doesNotMatch(card(editing, "view_b"), /\/rename|name="server"|Move folder/);
  assert.match(card(editing, "view_b"), /Edit<\/button>/);
  // case: an unknown or invalid value shows the read view and is not echoed
  for (const value of ["ghost", "../x", "<script>alert(1)</script>"]) {
    const page = await (await get(`/admin/mods?edit=${encodeURIComponent(value)}`, lib.cookie)).text();
    assert.doesNotMatch(page, /Done<\/button>/, value);
    assert.doesNotMatch(page, /<script>alert/, value);
  }
  assert.doesNotMatch(await (await get("/admin/mods?edit=a&edit=b", lib.cookie)).text(), /Done<\/button>/);
});

test("a change in edit mode lands in edit mode again, a merge or a deleted mod in the read view", async () => {
  const lib = makeAdmin("land-lib", { library: true });
  addVersion("land_a", "1", { "Mods/tech/LandA/a.lua": "a" });
  addVersion("land_a", "2", { "Mods/tech/LandA/a.lua": "a2" });
  addVersion("land_b", "1", { "Mods/tech/LandB/b.lua": "b" });
  const where = async (url, fields) => {
    const res = await fetch(`${base}${url}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: lib.cookie },
      body: new URLSearchParams(fields),
      redirect: "manual",
    });
    return [res.status, res.headers.get("location")];
  };
  assert.deepEqual(await where("/admin/mods/land_a/rename", { name: "Land" }), [302, "/admin/mods?edit=land_a"]);
  assert.deepEqual(await where("/admin/mods/land_a/rename", { name: "" }), [302, "/admin/mods?edit=land_a"]);
  assert.deepEqual(await where("/admin/mods/land_a/versions/1/folder", { from: "Mods/tech/LandA", to: "Mods/aircraft/LandA" }), [302, "/admin/mods?edit=land_a"]);
  assert.deepEqual(await where("/admin/mods/land_a/assign", { server: String(serverId("one")) }), [302, "/admin/mods?edit=land_a"]);
  // case: a refused merge stays in edit mode, a merge that worked leaves it
  assert.deepEqual(await where("/admin/mods/land_a/merge", { version: "1", target: "nonsense" }), [302, "/admin/mods?edit=land_a"]);
  assert.deepEqual(await where("/admin/mods/land_a/merge", { version: "9", target: "land_b|1" }), [302, "/admin/mods?edit=land_a"]);
  assert.deepEqual(await where("/admin/mods/land_b/merge", { version: "1", target: "land_a|2" }), [302, "/admin/mods"]);
  // case: a version deleted from edit mode stays there, from the read view it does not
  assert.deepEqual(await where("/admin/mods/land_a/versions/1/delete", { edit: "1" }), [302, "/admin/mods?edit=land_a"]);
  addVersion("land_a", "3", { "Mods/tech/LandA3/a.lua": "a3" });
  assert.deepEqual(await where("/admin/mods/land_a/versions/3/delete", {}), [302, "/admin/mods"]);
  // case: the last version goes with the mod, even from edit mode the page falls back
  assert.deepEqual(await where("/admin/mods/land_a/versions/2/delete", { edit: "1" }), [302, "/admin/mods"]);
  addVersion("land_c", "1", { "Mods/tech/LandC/c.lua": "c" });
  assert.deepEqual(await where("/admin/mods/land_c/delete", { edit: "1" }), [302, "/admin/mods"]);
});

test("a bad id or path in a form is refused before the agent is asked", async () => {
  const holder = makeAdmin("bad-holder");
  serversDb.setPermission(holder.id, serverId("one"), "mods", true);
  let out = await postForm("/s/one/mods/adopt", { rel: "Config/a/b", mod_id: "../x" }, holder.cookie);
  assert.match(out.text, /not valid/);
  out = await postForm("/s/one/mods/adopt", { rel: "Config/a/b", mod_id: "" }, holder.cookie);
  assert.match(out.text, /A hand-installed mod is a folder like/);
  out = await postForm("/s/one/mods/disable", { mod_id: "a/b" }, holder.cookie);
  assert.match(out.text, /not a valid mod/);
  const lib = makeAdmin("bad-lib", { library: true });
  assert.equal((await postForm("/admin/mods/..%2Fx/assign", {}, lib.cookie)).res.status, 400);
});

test("deleting a whole mod from the library drops its assignments", async () => {
  const lib = makeAdmin("del-lib", { library: true });
  addVersion("gonemod", "1", { "Mods/tech/Gone/a.lua": "a" });
  await postForm("/admin/mods/gonemod/assign", { server: String(serverId("one")) }, lib.cookie);
  assert.deepEqual(modsDb.getAssignedModIds(serverId("one")).includes("gonemod"), true);
  const out = await postForm("/admin/mods/gonemod/delete", {}, lib.cookie);
  assert.match(out.text, /Mod deleted/);
  assert.equal(modsDb.getAssignedModIds(serverId("one")).includes("gonemod"), false);
  assert.equal(fs.existsSync(path.join(savedGames, "_mod-library", "gonemod")), false);
});

test("an agent that cannot be reached shows a problem, not a crash", async () => {
  const lib = makeAdmin("down-lib", { library: true });
  const holder = makeAdmin("down-holder");
  serversDb.setPermission(holder.id, serverId("one"), "mods", true);
  const url = process.env.MISSION_AGENT_URL;
  process.env.MISSION_AGENT_URL = "http://127.0.0.1:9";
  try {
    assert.match(await (await get("/admin/mods", lib.cookie)).text(), /cannot be reached/);
    assert.match(await (await get("/s/one/mods", holder.cookie)).text(), /cannot be reached/);
  } finally {
    process.env.MISSION_AGENT_URL = url;
  }
});

test("the library name cannot be used as a server's instance name", async () => {
  const site = makeAdmin("reserved-site", { site: true });
  const out = await postForm("/admin/servers", { slug: "lib", name: "Lib", instance_name: "_Mod-Library" }, site.cookie);
  assert.match(out.text, /kept for the mod library/);
  assert.equal(serversDb.getServerBySlug("lib"), undefined);
});

test("the mods page offers a restart button only to someone who may restart, and the restart page shows the state", async () => {
  const mods = makeAdmin("restart-mods");
  const both = makeAdmin("restart-both");
  serversDb.setPermission(mods.id, serverId("one"), "mods", true);
  serversDb.setPermission(both.id, serverId("one"), "mods", true);
  serversDb.setPermission(both.id, serverId("one"), "restart", true);
  assert.doesNotMatch(await (await get("/s/one/mods", mods.cookie)).text(), /Restart server/);
  const page = await (await get("/s/one/mods", both.cookie)).text();
  assert.match(page, /action="\/s\/one\/restart"/);
  assert.match(page, /Restart server/);
  // the agent here is the real one on a machine with no dcs process, so the state is a plain text, not a crash
  assert.match(page, /class="state-line"/);
  const restartPage = await (await get("/s/one/restart", both.cookie)).text();
  assert.match(restartPage, /class="state-line"/);
});

test("the mods page says a change waits for a restart only when the server started before it", async () => {
  const lib = makeAdmin("restart-lib", { library: true });
  const holder = makeAdmin("restart-holder");
  serversDb.setPermission(holder.id, serverId("two"), "mods", true);
  addVersion("restartmod", "1", { "Mods/tech/Restart/a.lua": "one" });
  await postForm("/admin/mods/restartmod/assign", { server: String(serverId("two")) }, lib.cookie);
  const enabled = await postForm("/s/two/mods/enable", { mod_id: "restartmod", version: "1" }, holder.cookie);
  assert.doesNotMatch(enabled.text, /not assigned/);

  const agentApp = require("../src/agent");
  const original = agentApp.locals.statusManager;
  const statusOf = (startedAt) => ({ statuses: async () => ({ Inst_Two: { state: "running", color: "green", text: "Running", players: 0, maxPlayers: 8, startedAt } }) });
  try {
    // case: the process started before the change, a restart is needed
    agentApp.locals.statusManager = statusOf(Date.now() - 60000);
    assert.match(await (await get("/s/two/mods", holder.cookie)).text(), /waiting for a restart/);
    // case: the process started after the change
    agentApp.locals.statusManager = statusOf(Date.now() + 60000);
    assert.doesNotMatch(await (await get("/s/two/mods", holder.cookie)).text(), /waiting for a restart/);
    // case: no process, the change loads at the next start
    agentApp.locals.statusManager = statusOf(null);
    assert.doesNotMatch(await (await get("/s/two/mods", holder.cookie)).text(), /waiting for a restart/);
  } finally {
    agentApp.locals.statusManager = original;
  }
});

test("a library admin downloads a version as a zip, and the page offers the button", async () => {
  const lib = makeAdmin("dl-lib", { library: true });
  const plain = makeAdmin("dl-plain");
  addVersion("dlmod", "1", { "Mods/tech/Dl/a.lua": "download-content" });
  const page = await (await get("/admin/mods", lib.cookie)).text();
  assert.match(page, /action="\/admin\/mods\/dlmod\/versions\/1\/download"/);

  const res = await get("/admin/mods/dlmod/versions/1/download", lib.cookie);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/zip");
  assert.match(res.headers.get("content-disposition") || "", /filename="dlmod-1\.zip"/);
  const body = Buffer.from(await res.arrayBuffer());
  assert.ok(body.includes("Mods/tech/Dl/a.lua"));
  assert.ok(body.includes("download-content"));

  // without the library permission there is no download
  assert.equal((await get("/admin/mods/dlmod/versions/1/download", plain.cookie)).status, 403);
  // a bad id never reaches the agent
  assert.equal((await get("/admin/mods/dlmod/versions/..%2Fx/download", lib.cookie)).status, 400);
});

test("a server page downloads only what is assigned to that server", async () => {
  const lib = makeAdmin("dl-srv-lib", { library: true });
  const holder = makeAdmin("dl-srv-holder");
  const other = makeAdmin("dl-srv-other");
  serversDb.setPermission(holder.id, serverId("one"), "mods", true);
  serversDb.setPermission(other.id, serverId("two"), "mods", true);
  addVersion("dlassigned", "1", { "Mods/tech/DlA/a.lua": "assigned-content" });
  addVersion("dlassigned", "2", { "Mods/tech/DlA/a.lua": "assigned-content-two" });
  addVersion("dlfree", "1", { "Mods/tech/DlF/a.lua": "free-content" });
  await postForm("/admin/mods/dlassigned/assign", { server: String(serverId("one")) }, lib.cookie);

  const page = await (await get("/s/one/mods", holder.cookie)).text();
  assert.match(page, /action="\/s\/one\/mods\/dlassigned\/download"/);
  assert.doesNotMatch(page, /dlfree\/download/);

  const res = await get("/s/one/mods/dlassigned/download?version=2", holder.cookie);
  assert.equal(res.status, 200);
  assert.ok(Buffer.from(await res.arrayBuffer()).includes("assigned-content-two"));

  // a mod that is not assigned here is refused with a line on the page
  let out = await postFollow("/s/one/mods/dlfree/download?version=1", holder.cookie);
  assert.match(out, /not assigned to this server/);
  // another server's mods permission does not help
  assert.equal((await get("/s/one/mods/dlassigned/download?version=1", other.cookie)).status, 403);
  // a version that does not exist comes back as a line on the page
  out = await postFollow("/s/one/mods/dlassigned/download?version=9", holder.cookie);
  assert.match(out, /not in the library/);
});

test("with downloads off the buttons are gone and the route says why", async () => {
  const lib = makeAdmin("dl-off-lib", { library: true });
  const holder = makeAdmin("dl-off-holder");
  serversDb.setPermission(holder.id, serverId("one"), "mods", true);
  addVersion("dloff", "1", { "Mods/tech/DlOff/a.lua": "a" });
  await postForm("/admin/mods/dloff/assign", { server: String(serverId("one")) }, lib.cookie);
  process.env.AGENT_MOD_DOWNLOADS = "off";
  try {
    assert.doesNotMatch(await (await get("/admin/mods", lib.cookie)).text(), /dloff\/versions\/1\/download/);
    assert.doesNotMatch(await (await get("/s/one/mods", holder.cookie)).text(), /dloff\/download/);
    assert.match(await postFollow("/admin/mods/dloff/versions/1/download", lib.cookie), /Mod downloads are turned off/);
    assert.match(await postFollow("/s/one/mods/dloff/download?version=1", holder.cookie), /Mod downloads are turned off/);
  } finally {
    delete process.env.AGENT_MOD_DOWNLOADS;
  }
  assert.match(await (await get("/admin/mods", lib.cookie)).text(), /dloff\/versions\/1\/download/);
});

test("deleting a version is refused while a download of it runs", async () => {
  const lib = makeAdmin("dl-held-lib", { library: true });
  addVersion("dlheld", "1", { "Mods/tech/DlHeld/big.bin": Buffer.alloc(32 * 1024 * 1024, 2) });
  const controller = new AbortController();
  const res = await fetch(`${base}/admin/mods/dlheld/versions/1/download`, { headers: { Cookie: lib.cookie }, signal: controller.signal });
  const reader = res.body.getReader();
  await reader.read();
  const out = await postForm("/admin/mods/dlheld/versions/1/delete", {}, lib.cookie);
  assert.match(out.text, /A download of this mod is running/);
  controller.abort();
  await reader.cancel().catch(() => {});
});

test("an agent from before downloads shows no button, and a direct call says to update it", async () => {
  const lib = makeAdmin("dl-old-lib", { library: true });
  // a stand-in agent that knows the library list but answers 404 with no code for anything else
  const http = require("node:http");
  const old = http.createServer((req, res) => {
    if (req.url === "/admin/mods/library") return res.setHeader("Content-Type", "application/json"), res.end(JSON.stringify({ mods: [{ id: "oldmod", name: "oldmod", versions: [{ id: "1", enabledOn: [] }] }] }));
    res.statusCode = 404;
    res.end("Not found");
  });
  await new Promise((resolve) => old.listen(0, "127.0.0.1", resolve));
  const real = process.env.MISSION_AGENT_URL;
  process.env.MISSION_AGENT_URL = `http://127.0.0.1:${old.address().port}`;
  try {
    const page = await (await get("/admin/mods", lib.cookie)).text();
    assert.match(page, /oldmod/);
    assert.doesNotMatch(page, /versions\/1\/download/);
    assert.match(await postFollow("/admin/mods/oldmod/versions/1/download", lib.cookie), /too old for mod downloads/);
  } finally {
    process.env.MISSION_AGENT_URL = real;
    await new Promise((resolve) => old.close(resolve));
  }
});
