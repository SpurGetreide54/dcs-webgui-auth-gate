const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");

const TOKEN = "mod-download-token";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "mod-download-"));
process.env.AGENT_PORT = "0";
process.env.MISSION_AGENT_TOKEN = TOKEN;
process.env.DCS_SAVED_GAMES_ROOT = root;
process.env.AGENT_LOG_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mod-download-log-")), "agent.log");

const app = require("../src/agent");
const { createModEngine } = require("../src/modEngine");

let server, base;
const auth = { Authorization: `Bearer ${TOKEN}` };
const get = (url, headers = auth) => fetch(`${base}${url}`, { headers });

// puts files into one library version
function addVersion(modId, version, files) {
  const dir = path.join(root, "_mod-library", modId, "versions", version);
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
}

// the entry names of a zip, read from its central directory
function zipNames(buffer) {
  // the end record is the last 22 bytes when the zip has no comment
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, "no end of central directory record");
  const count = buffer.readUInt16LE(end + 10);
  let at = buffer.readUInt32LE(end + 16);
  const names = [];
  for (let i = 0; i < count; i += 1) {
    assert.equal(buffer.readUInt32LE(at), 0x02014b50, "central directory entry");
    const nameLength = buffer.readUInt16LE(at + 28);
    const extraLength = buffer.readUInt16LE(at + 30);
    const commentLength = buffer.readUInt16LE(at + 32);
    names.push(buffer.toString("utf8", at + 46, at + 46 + nameLength));
    at += 46 + nameLength + extraLength + commentLength;
  }
  return names.sort();
}

test.before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.on("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => {
  delete process.env.AGENT_MOD_DOWNLOADS;
  server.close();
});

test("the download route needs the bearer token", async () => {
  addVersion("tokmod", "1", { "Mods/tech/Tok/a.lua": "a" });
  assert.equal((await get("/admin/mods/library/tokmod/1/download", {})).status, 401);
});

test("a version comes back as one zip with the paths of the version folder", async () => {
  addVersion("zipmod", "2", {
    "Mods/tech/Zip Mod/entry.lua": "entry-content",
    "Mods/tech/Zip Mod/Größe mit Leerzeichen.txt": "odd-content",
    "CoreMods/aircraft/Zip/core.lua": "core-content",
  });
  const res = await get("/admin/mods/library/zipmod/2/download?requestedBy=tester");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/zip");
  assert.match(res.headers.get("content-disposition") || "", /filename="zipmod-2\.zip"/);
  const body = Buffer.from(await res.arrayBuffer());
  assert.deepEqual(zipNames(body), [
    "CoreMods/aircraft/Zip/core.lua",
    "Mods/tech/Zip Mod/Größe mit Leerzeichen.txt",
    "Mods/tech/Zip Mod/entry.lua",
  ]);
  // the zip only stores, so the content is there as plain bytes
  assert.ok(body.includes("entry-content"));
  assert.ok(body.includes("core-content"));
});

test("a version that is not there, and a bad id, are refused", async () => {
  assert.equal((await get("/admin/mods/library/nomod/1/download")).status, 404);
  assert.equal((await get("/admin/mods/library/zipmod/9/download")).status, 404);
  assert.equal((await get("/admin/mods/library/zipmod/..%2Fx/download")).status, 400);
  fs.mkdirSync(path.join(root, "_mod-library", "emptymod", "versions", "1"), { recursive: true });
  assert.equal((await get("/admin/mods/library/emptymod/1/download")).status, 400);
});

test("a version holding a link is refused, nothing is read through it", async () => {
  addVersion("linkmod", "1", { "Mods/tech/Link/a.lua": "a" });
  const outside = path.join(root, "outside.txt");
  fs.writeFileSync(outside, "secret");
  try {
    fs.symlinkSync(outside, path.join(root, "_mod-library", "linkmod", "versions", "1", "leak.txt"));
  } catch {
    // case: this system may not make links, nothing to check
    return;
  }
  const res = await get("/admin/mods/library/linkmod/1/download");
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /holds a link at leak\.txt/);
});

test("the library answer says whether downloads are on, and the off switch refuses the route", async () => {
  addVersion("switchmod", "1", { "Mods/tech/Switch/a.lua": "a" });
  let library = await (await get("/admin/mods/library")).json();
  assert.equal(library.downloadsEnabled, true);

  process.env.AGENT_MOD_DOWNLOADS = "off";
  try {
    library = await (await get("/admin/mods/library")).json();
    assert.equal(library.downloadsEnabled, false);
    const res = await get("/admin/mods/library/switchmod/1/download");
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, "downloads-off");
  } finally {
    delete process.env.AGENT_MOD_DOWNLOADS;
  }
  assert.equal((await get("/admin/mods/library/switchmod/1/download")).status, 200);
});

test("a delete waits while a download holds the version", async () => {
  addVersion("heldmod", "1", { "Mods/tech/Held/a.lua": "a" });
  addVersion("heldmod", "2", { "Mods/tech/Held/a.lua": "b" });
  const engine = createModEngine({ savedGamesRoot: root });
  const first = await engine.openDownload({ modId: "heldmod", version: "1" });
  assert.equal(first.ok, true);
  const second = await engine.openDownload({ modId: "heldmod", version: "1" });

  // case: one version held, the other is free, the whole mod is held
  assert.equal((await engine.deleteFromLibrary({ modId: "heldmod", version: "1" })).code, "busy");
  assert.equal((await engine.deleteFromLibrary({ modId: "heldmod" })).code, "busy");
  assert.equal((await engine.deleteFromLibrary({ modId: "heldmod", version: "2" })).ok, true);

  // case: two downloads of one version, the hold lasts until both are done
  first.release();
  first.release();
  assert.equal((await engine.deleteFromLibrary({ modId: "heldmod", version: "1" })).code, "busy");
  second.release();
  assert.equal((await engine.deleteFromLibrary({ modId: "heldmod", version: "1" })).ok, true);
});

test("a finished download frees the version, a delete works afterwards", async () => {
  addVersion("freemod", "1", { "Mods/tech/Free/a.lua": "a" });
  const res = await get("/admin/mods/library/freemod/1/download");
  await res.arrayBuffer();
  // the hold is released when the stream ends on the agent, give it a moment
  let deleted;
  for (let i = 0; i < 20; i += 1) {
    deleted = await fetch(`${base}/admin/mods/library/freemod/1`, { method: "DELETE", headers: auth });
    if (deleted.status === 200) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(deleted.status, 200);
});

test("a browser that gives up mid-download frees the version too", async () => {
  // a file bigger than the socket buffers, so the stream is still running when the client leaves
  addVersion("quitmod", "1", { "Mods/tech/Quit/big.bin": Buffer.alloc(32 * 1024 * 1024, 1) });
  const controller = new AbortController();
  const res = await fetch(`${base}/admin/mods/library/quitmod/1/download`, { headers: auth, signal: controller.signal });
  const reader = res.body.getReader();
  await reader.read();
  controller.abort();
  await reader.cancel().catch(() => {});
  let deleted;
  for (let i = 0; i < 40; i += 1) {
    deleted = await fetch(`${base}/admin/mods/library/quitmod/1`, { method: "DELETE", headers: auth });
    if (deleted.status === 200) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(deleted.status, 200);
});
