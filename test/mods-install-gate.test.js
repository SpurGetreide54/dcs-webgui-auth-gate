const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const http = require("node:http");
const crypto = require("node:crypto");

// the real agent runs in this process on a temp saved games folder, the gate talks to it
const tag = crypto.randomBytes(6).toString("hex");
const savedGames = fs.mkdtempSync(path.join(os.tmpdir(), `mods-install-sg-${tag}-`));
const AGENT_TOKEN = "mods-install-agent-token";
process.env.AGENT_PORT = "0";
process.env.MISSION_AGENT_TOKEN = AGENT_TOKEN;
process.env.DCS_SAVED_GAMES_ROOT = savedGames;
process.env.AGENT_LOG_FILE = path.join(os.tmpdir(), `mods-install-agent-${tag}.log`);
const sqlitePath = path.join(os.tmpdir(), `auth-gate-test-install-${tag}.sqlite`);
const logPath = path.join(os.tmpdir(), `auth-gate-test-install-log-${tag}.log`);
process.env.SQLITE_PATH = sqlitePath;
process.env.AUTH_GATE_LOG_PATH = logPath;
process.env.ACTIVE_SLOT_PATH = path.join(os.tmpdir(), `auth-gate-test-install-slot-${tag}`);
process.env.COOKIE_SECURE = "false";

const GIB = 1024 * 1024 * 1024;
let agentServer, gateServer, base, db, auth, linkServer, linkOrigin;
const realSevenZip = require("../src/sevenZip");

// a stand-in for 7-Zip, an archive is a json file naming its files
const fakeSevenZip = {
  hasArchiveExtension: realSevenZip.hasArchiveExtension,
  async listArchive(file) {
    try {
      return { ok: true, totalSize: 100, fileCount: Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).files).length };
    } catch {
      return { ok: false, error: "The archive could not be read." };
    }
  },
  async extractArchive(file, dest) {
    for (const [rel, text] of Object.entries(JSON.parse(fs.readFileSync(file, "utf8")).files)) {
      fs.mkdirSync(path.dirname(path.join(dest, rel)), { recursive: true });
      fs.writeFileSync(path.join(dest, rel), text);
    }
    return { ok: true };
  },
};

// the bytes of a fake archive
const archive = (files) => Buffer.from(JSON.stringify({ files }));

function makeAdmin(username, { library = false } = {}) {
  const id = db.prepare("INSERT INTO admins (username, password_hash, can_manage_mod_library) VALUES (?, 'x', ?)").run(username, library ? 1 : 0).lastInsertRowid;
  return { id, cookie: `dcs_session=${auth.createSession(id)}` };
}

const get = (url, cookie) => fetch(`${base}${url}`, { headers: { Cookie: cookie }, redirect: "manual" });

// posts a form and returns the status and the page after the redirect, flash included
async function postForm(url, fields, cookie) {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) for (const v of [].concat(value)) body.append(key, v);
  const res = await fetch(`${base}${url}`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie }, body, redirect: "manual" });
  if (res.status !== 302) return { res, text: await res.text() };
  const flashCookie = (res.headers.get("set-cookie") || "").split(";")[0];
  const follow = await fetch(new URL(res.headers.get("location"), base), { headers: { Cookie: [cookie, flashCookie].filter(Boolean).join("; ") } });
  return { res, text: await follow.text() };
}

// sends a whole archive to the gate in pieces
async function upload(cookie, name, bytes, pieceSize) {
  let offset = 0;
  let last;
  while (offset < bytes.length) {
    const end = Math.min(offset + pieceSize, bytes.length);
    last = await fetch(`${base}/admin/mods/install/upload?name=${encodeURIComponent(name)}&offset=${offset}&total=${bytes.length}`, {
      method: "PUT",
      headers: { Cookie: cookie, "Content-Type": "application/octet-stream" },
      body: bytes.subarray(offset, end),
    });
    const data = await last.json();
    assert.equal(last.status, 200, JSON.stringify(data));
    offset = data.size;
  }
}

test.before(async () => {
  const agentApp = require("../src/agent");
  const { createInstallManager } = require("../src/modInstall");
  const { createLinkJob } = require("../src/modLinkJob");
  const manager = createInstallManager({ savedGamesRoot: savedGames, sevenZip: fakeSevenZip, freeBytes: async () => 100 * GIB });
  agentApp.locals.installManager = manager;
  agentApp.locals.linkJob = createLinkJob({ installManager: manager, maxBytes: 1e6, options: { allowHttp: true, allowPrivate: true }, pollMs: 10 });
  agentServer = agentApp.listen(0, "127.0.0.1");
  await new Promise((resolve) => agentServer.on("listening", resolve));
  process.env.MISSION_AGENT_URL = `http://127.0.0.1:${agentServer.address().port}`;
  const app = require("../src/server");
  db = require("../src/db");
  auth = require("../src/auth");
  gateServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => gateServer.on("listening", resolve));
  base = `http://127.0.0.1:${gateServer.address().port}`;

  const linked = archive({ "CoreStuff/entry.lua": "e", "CoreStuff/a.txt": "a" });
  linkServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Length": linked.length });
    res.end(linked);
  });
  await new Promise((resolve) => linkServer.listen(0, "127.0.0.1", resolve));
  linkOrigin = `http://127.0.0.1:${linkServer.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => gateServer.close(resolve));
  await new Promise((resolve) => agentServer.close(resolve));
  await new Promise((resolve) => linkServer.close(resolve));
  db.close();
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(sqlitePath + suffix, { force: true });
  fs.rmSync(savedGames, { recursive: true, force: true });
  for (const file of [logPath, process.env.AGENT_LOG_FILE]) fs.rmSync(file, { force: true });
});

test("every install route needs the library permission", async () => {
  const plain = makeAdmin("inst-plain");
  assert.equal((await get("/admin/mods/install", plain.cookie)).status, 403);
  for (const route of ["start", "part", "link", "link/cancel", "remove-part", "cancel", "review"]) {
    const res = await fetch(`${base}/admin/mods/install/${route}`, { method: "POST", headers: { Cookie: plain.cookie }, redirect: "manual" });
    assert.equal(res.status, 403, route);
  }
  const put = await fetch(`${base}/admin/mods/install/upload?name=a.zip&offset=0&total=1`, { method: "PUT", headers: { Cookie: plain.cookie }, body: "x" });
  assert.equal(put.status, 403);
});

test("upload in pieces, review, add a second archive by link, install one mod with two archives", async () => {
  const lib = makeAdmin("inst-lib", { library: true });
  const first = await postForm("/admin/mods/install/start", {}, lib.cookie);
  assert.match(first.text, /Upload from this computer/);
  // the page script names the type itself, a sliced file has none
  assert.match(first.text, /"Content-Type": "application\/octet-stream"/);

  const bytes = archive({ "wrapper/Heli/entry.lua": "e", "wrapper/Heli/Shapes/s.edm": "s" });
  await upload(lib.cookie, "Heli.zip", bytes, 20);
  const afterPart = await postForm("/admin/mods/install/part", { fileName: "Heli.zip" }, lib.cookie);
  assert.equal(afterPart.res.status, 302);
  await app().installManager.idle();
  const review = await (await get("/admin/mods/install", lib.cookie)).text();
  assert.match(review, /Heli\.zip/);
  assert.match(review, /value="Mods\/tech\/Heli"/);
  assert.match(review, /Add another archive to this mod/);

  // the second archive comes by link
  const linkRes = await postForm("/admin/mods/install/link", { link: `${linkOrigin}/CoreStuff.zip` }, lib.cookie);
  assert.equal(linkRes.res.status, 302);
  await app().linkJob.idle();
  await app().installManager.idle();
  const both = await (await get("/admin/mods/install", lib.cookie)).text();
  assert.match(both, /CoreStuff\.zip/);

  // the core part goes into CoreMods, the rest as guessed
  const status = await (await fetch(`${process.env.MISSION_AGENT_URL}/admin/mods/install`, { headers: { Authorization: `Bearer ${AGENT_TOKEN}` } })).json();
  const core = status.parts.find((p) => p.name === "CoreStuff.zip");
  const heli = status.parts.find((p) => p.name === "Heli.zip");
  const done = await postForm(
    "/admin/mods/install/review",
    {
      action: "install",
      mod_id: "bo-105",
      name: "BO-105",
      version: "1",
      [`keep-${heli.n}-0`]: "on",
      [`dest-${heli.n}-0`]: "Mods/tech/Heli",
      [`keep-${core.n}-0`]: "on",
      [`dest-${core.n}-0`]: "CoreMods/tech/CoreStuff",
    },
    lib.cookie
  );
  assert.equal(done.res.status, 302);
  assert.match(done.text, /bo-105 version 1 is in the library/);
  const versionDir = path.join(savedGames, "_mod-library", "bo-105", "versions", "1");
  assert.ok(fs.existsSync(path.join(versionDir, "Mods", "tech", "Heli", "entry.lua")));
  assert.ok(fs.existsSync(path.join(versionDir, "CoreMods", "tech", "CoreStuff", "entry.lua")));
  assert.equal(JSON.parse(fs.readFileSync(path.join(savedGames, "_mod-library", "bo-105", "mod.json"), "utf8")).name, "BO-105");
});

test("a bad id is refused, a new version of an existing mod keeps its name, cancel clears the job", async () => {
  const lib = makeAdmin("inst-lib2", { library: true });
  await postForm("/admin/mods/install/start", {}, lib.cookie);
  await upload(lib.cookie, "Again.zip", archive({ "Again/entry.lua": "e" }), 1000);
  await postForm("/admin/mods/install/part", { fileName: "Again.zip" }, lib.cookie);
  await app().installManager.idle();
  const bad = await postForm("/admin/mods/install/review", { action: "install", mod_id: "../x", version: "1", "keep-1-0": "on", "dest-1-0": "Mods/tech/Again" }, lib.cookie);
  assert.match(bad.text, /letters, digits/);
  const ok = await postForm("/admin/mods/install/review", { action: "install", mod_id: "bo-105", name: "Other name", version: "2", "keep-1-0": "on", "dest-1-0": "Mods/tech/Again" }, lib.cookie);
  assert.match(ok.text, /bo-105 version 2 is in the library/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(savedGames, "_mod-library", "bo-105", "mod.json"), "utf8")).name, "BO-105");

  await postForm("/admin/mods/install/start", {}, lib.cookie);
  const cancelled = await postForm("/admin/mods/install/cancel", {}, lib.cookie);
  assert.match(cancelled.text, /The install was cancelled|Start an install/);
});

test("remembered destinations show up on the next install of the same mod", async () => {
  const lib = makeAdmin("inst-lib4", { library: true });
  await postForm("/admin/mods/install/start", {}, lib.cookie);
  await upload(lib.cookie, "Kept.zip", archive({ "Kept/entry.lua": "e" }), 1000);
  await postForm("/admin/mods/install/part", { fileName: "Kept.zip" }, lib.cookie);
  await app().installManager.idle();
  const first = await (await get("/admin/mods/install", lib.cookie)).text();
  assert.match(first, /Remember these destinations/);
  assert.match(first, /guessed/);
  await postForm("/admin/mods/install/review", { action: "install", mod_id: "Kept", version: "1", remember: "1", "keep-1-0": "on", "dest-1-0": "Mods/tech/Elsewhere" }, lib.cookie);

  await postForm("/admin/mods/install/start", {}, lib.cookie);
  await upload(lib.cookie, "Kept2.zip", archive({ "Kept/entry.lua": "e2" }), 1000);
  await postForm("/admin/mods/install/part", { fileName: "Kept2.zip" }, lib.cookie);
  await app().installManager.idle();
  const second = await (await get("/admin/mods/install", lib.cookie)).text();
  assert.match(second, /value="Mods\/tech\/Elsewhere"/);
  assert.match(second, /remembered/);
  await postForm("/admin/mods/install/cancel", {}, lib.cookie);
});

test("an archive with its own structure shows the mods inside and names the mod after the one it holds", async () => {
  const lib = makeAdmin("inst-lib5", { library: true });
  await postForm("/admin/mods/install/start", {}, lib.cookie);
  await upload(lib.cookie, "Packed Name.zip", archive({ "Mods/tech/Pylons/entry.lua": "e", "Mods/tech/Pylons/a.lua": "a" }), 1000);
  await postForm("/admin/mods/install/part", { fileName: "Packed Name.zip" }, lib.cookie);
  await app().installManager.idle();
  const page = await (await get("/admin/mods/install", lib.cookie)).text();
  assert.match(page, /<strong>Pylons<\/strong>/);
  assert.match(page, /in the archive Mods\/tech\/Pylons, ends up at <span class="ends-at" data-rest="\/tech\/Pylons">Mods\/tech\/Pylons<\/span>/);
  assert.match(page, /name="mod_id" value="Pylons"/);
  // the Kind column shows the type, not the package kind
  assert.match(page, /<span class="kind-cell"[^>]*data-structure="1"[^>]*>tech<\/span>/);
  await postForm("/admin/mods/install/cancel", {}, lib.cookie);
});

test("an unstructured aircraft mod is guessed as aircraft with the reason, a plain one as tech", async () => {
  const lib = makeAdmin("inst-lib6", { library: true });
  await postForm("/admin/mods/install/start", {}, lib.cookie);
  await upload(lib.cookie, "Plane.zip", archive({ "Plane/entry.lua": 'make_flyable("Plane", current_mod_path)' }), 1000);
  await postForm("/admin/mods/install/part", { fileName: "Plane.zip" }, lib.cookie);
  await app().installManager.idle();
  const page = await (await get("/admin/mods/install", lib.cookie)).text();
  assert.match(page, /value="Mods\/aircraft\/Plane"/);
  assert.match(page, /guessed, entry\.lua calls make_flyable/);
  assert.match(page, /<span class="kind-cell"[^>]*data-structure="0"[^>]*>aircraft<\/span>/);
  await postForm("/admin/mods/install/cancel", {}, lib.cookie);
});

test("the password prompt asks for a user name only for a plain link, never for a Nextcloud share", () => {
  const modViews = require("../src/modViews");
  const page = (linkKind) =>
    modViews.installPage({
      admin: { username: "a", can_manage_mod_library: 1 },
      install: { state: "waiting", parts: [] },
      link: { state: "needs", needs: "password", linkKind, link: "https://x.example/a" },
      library: null,
      suggested: "",
    });
  assert.doesNotMatch(page("share"), /name="user"/);
  assert.match(page("share"), /name="password"/);
  assert.match(page("plain"), /name="user"/);
});

test("a piece that is out of order is answered with the agent's size", async () => {
  const lib = makeAdmin("inst-lib3", { library: true });
  await postForm("/admin/mods/install/start", {}, lib.cookie);
  const first = await fetch(`${base}/admin/mods/install/upload?name=Piece.zip&offset=0&total=100`, { method: "PUT", headers: { Cookie: lib.cookie, "Content-Type": "application/octet-stream" }, body: Buffer.alloc(10) });
  assert.equal(first.status, 200);
  const skipped = await fetch(`${base}/admin/mods/install/upload?name=Piece.zip&offset=50&total=100`, { method: "PUT", headers: { Cookie: lib.cookie, "Content-Type": "application/octet-stream" }, body: Buffer.alloc(10) });
  assert.equal(skipped.status, 409);
  assert.equal((await skipped.json()).size, 10);
  await postForm("/admin/mods/install/cancel", {}, lib.cookie);
});

// a browser slices a file into a Blob with no type, so fetch sends the piece with no Content-Type
test("a piece sent without a content type still arrives", async () => {
  const lib = makeAdmin("inst-bare", { library: true });
  await postForm("/admin/mods/install/start", {}, lib.cookie);
  const piece = await fetch(`${base}/admin/mods/install/upload?name=Bare.zip&offset=0&total=10`, { method: "PUT", headers: { Cookie: lib.cookie }, body: new Blob([Buffer.alloc(10)]) });
  const data = await piece.json();
  assert.equal(piece.status, 200, JSON.stringify(data));
  assert.equal(data.size, 10);
  await postForm("/admin/mods/install/cancel", {}, lib.cookie);
});

// an empty piece is a fault, it must not read as "the agent has 0 bytes" and be sent again for ever
test("an empty piece is refused", async () => {
  const lib = makeAdmin("inst-empty", { library: true });
  await postForm("/admin/mods/install/start", {}, lib.cookie);
  const piece = await fetch(`${base}/admin/mods/install/upload?name=Empty.zip&offset=0&total=10`, { method: "PUT", headers: { Cookie: lib.cookie, "Content-Type": "application/octet-stream" }, body: Buffer.alloc(0) });
  assert.equal(piece.status, 400);
  await postForm("/admin/mods/install/cancel", {}, lib.cookie);
});

// the agent app that the gate talks to
function app() {
  return require("../src/agent").locals;
}
