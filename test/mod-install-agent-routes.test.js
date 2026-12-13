const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");

const TOKEN = "install-routes-token";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "install-routes-"));
process.env.AGENT_PORT = "0";
process.env.MISSION_AGENT_TOKEN = TOKEN;
process.env.DCS_SAVED_GAMES_ROOT = root;
process.env.AGENT_LOG_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "install-routes-log-")), "agent.log");

const app = require("../src/agent");
const { createInstallManager } = require("../src/modInstall");
const realSevenZip = require("../src/sevenZip");

const GIB = 1024 * 1024 * 1024;
let server, base, freeBytes;
const headers = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };
const call = (method, url, body) => fetch(`${base}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });

// the stand-in archive: json naming files, unpacked by copying them out
const fakeSevenZip = {
  hasArchiveExtension: realSevenZip.hasArchiveExtension,
  async listArchive(file) {
    try {
      const content = JSON.parse(fs.readFileSync(file, "utf8"));
      return { ok: true, totalSize: 100, fileCount: Object.keys(content.files).length };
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

// sends a body as one piece of an upload
const piece = (name, offset, total, bytes) =>
  fetch(`${base}/admin/mods/install/incoming/${encodeURIComponent(name)}?offset=${offset}&total=${total}`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/octet-stream" },
    body: bytes,
  });

test.before(async () => {
  freeBytes = 100 * GIB;
  app.locals.installManager = createInstallManager({ savedGamesRoot: root, sevenZip: fakeSevenZip, freeBytes: async () => freeBytes });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.on("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => server.close());

test("every install route needs the bearer token", async () => {
  for (const [method, url] of [
    ["GET", "/admin/mods/install"],
    ["POST", "/admin/mods/install"],
    ["PUT", "/admin/mods/install/incoming/a.zip?offset=0&total=1"],
    ["POST", "/admin/mods/install/part"],
    ["POST", "/admin/mods/install/update"],
    ["POST", "/admin/mods/install/remove-part"],
    ["POST", "/admin/mods/install/commit"],
    ["POST", "/admin/mods/install/cancel"],
  ]) {
    assert.equal((await fetch(`${base}${url}`, { method })).status, 401, `${method} ${url}`);
  }
});

test("no install is open at first, and an upload needs one", async () => {
  assert.equal((await (await call("GET", "/admin/mods/install")).json()).state, "idle");
  assert.equal((await piece("a.zip", 0, 3, "abc")).status, 409);
  assert.equal((await call("POST", "/admin/mods/install/cancel")).status, 404);
});

test("upload in pieces, process, review, commit", async () => {
  assert.equal((await call("POST", "/admin/mods/install", { requestedBy: "tester" })).status, 200);
  assert.equal((await call("POST", "/admin/mods/install")).status, 409, "a second job is refused");

  const archive = Buffer.from(JSON.stringify({ files: { "wrapper/AirPack/entry.lua": "e" } }));
  const half = Math.floor(archive.length / 2);
  let res = await piece("AirPack.zip", 0, archive.length, archive.subarray(0, half));
  assert.deepEqual(await res.json(), { ok: true, size: half, complete: false });
  // a piece from the wrong place is refused and says where the file ends
  res = await piece("AirPack.zip", 1, archive.length, archive.subarray(0, 1));
  assert.equal(res.status, 409);
  assert.equal((await res.json()).size, half);
  res = await piece("AirPack.zip", half, archive.length, archive.subarray(half));
  assert.deepEqual(await res.json(), { ok: true, size: archive.length, complete: true });

  assert.equal((await call("POST", "/admin/mods/install/part", { fileName: "AirPack.zip" })).status, 200);
  await app.locals.installManager.idle();
  const status = await (await call("GET", "/admin/mods/install")).json();
  assert.equal(status.state, "review");
  assert.equal(status.parts[0].items[0].destination, "Mods/tech/AirPack");
  // the status shows no host path
  assert.doesNotMatch(JSON.stringify(status), new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

  res = await call("POST", "/admin/mods/install/commit", { modId: "air-pack", name: "Air Pack", version: "1", requestedBy: "tester" });
  assert.equal(res.status, 200);
  assert.equal(fs.existsSync(path.join(root, "_mod-library", "air-pack", "versions", "1", "Mods", "tech", "AirPack", "entry.lua")), true);
  // the engine lists it at once
  const library = await (await call("GET", "/admin/mods/library")).json();
  assert.deepEqual(library.mods.map((m) => [m.id, m.name, m.versions.map((v) => v.id)]), [["air-pack", "Air Pack", ["1"]]]);
});

test("refusals: bad names, bad ranges, too big, no disk space, pieces that are too long", async () => {
  await call("POST", "/admin/mods/install");
  assert.equal((await piece("tool.exe", 0, 3, "abc")).status, 400);
  assert.equal((await piece("a b.zip", NaN, 3, "abc")).status, 400);
  assert.equal((await piece("a.zip", 0, 3 * GIB, "abc")).status, 413);
  freeBytes = 10 * GIB;
  const space = await piece("a.zip", 0, 3, "abc");
  assert.equal(space.status, 507);
  assert.equal((await space.json()).code, "no-space");
  freeBytes = 100 * GIB;
  // more bytes than the announced total are cut off
  const over = await piece("a.zip", 0, 2, "abcdef");
  assert.equal(over.status, 413);
  assert.equal(fs.existsSync(app.locals.installManager.incomingPath("a.zip")) && fs.statSync(app.locals.installManager.incomingPath("a.zip")).size, 0);
  // a file name with a path never reaches the folder
  assert.equal((await call("POST", "/admin/mods/install/part", { fileName: "../x.zip" })).status, 400);
  assert.equal((await call("POST", "/admin/mods/install/part", { fileName: "never-arrived.zip" })).status, 404);
});

test("review edits go through, a part can be removed, cancel clears the staging", async () => {
  await call("POST", "/admin/mods/install/cancel");
  await call("POST", "/admin/mods/install");
  const id = (await (await call("GET", "/admin/mods/install")).json()).id;
  const archive = Buffer.from(JSON.stringify({ files: { "Skin/description.lua": "d" } }));
  await piece("Skin.zip", 0, archive.length, archive);
  await call("POST", "/admin/mods/install/part", { fileName: "Skin.zip" });
  await app.locals.installManager.idle();
  let res = await call("POST", "/admin/mods/install/commit", { modId: "skin", name: "Skin", version: "1" });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /placeholder/);
  res = await call("POST", "/admin/mods/install/update", { placements: [{ part: 1, index: 0, destination: "Liveries/F-16C/Skin" }] });
  assert.equal(res.status, 200);
  assert.equal((await call("POST", "/admin/mods/install/update", { placements: [{ part: 9, index: 0, drop: true }] })).status, 400);
  assert.equal((await call("POST", "/admin/mods/install/remove-part", { n: 1 })).status, 200);
  assert.equal((await call("POST", "/admin/mods/install/cancel")).status, 200);
  assert.equal(fs.existsSync(path.join(root, "_mod-library", "_staging", id)), false);
});
