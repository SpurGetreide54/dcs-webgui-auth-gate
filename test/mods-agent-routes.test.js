const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const { mock } = require("node:test");

const TOKEN = "mods-routes-token";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "mods-routes-"));
process.env.AGENT_PORT = "0";
process.env.MISSION_AGENT_TOKEN = TOKEN;
process.env.DCS_SAVED_GAMES_ROOT = root;
process.env.AGENT_LOG_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mods-routes-log-")), "agent.log");

const app = require("../src/agent");

let server, base;
const headers = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };
const call = (method, url, body) => fetch(`${base}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });

// puts one file into a library version
function addVersion(modId, version, files) {
  const dir = path.join(root, "_mod-library", modId, "versions", version);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
}

test.before(async () => {
  fs.mkdirSync(path.join(root, "Srv", "Config"), { recursive: true });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.on("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => server.close());

test("every mod route needs the bearer token", async () => {
  for (const [method, url] of [
    ["GET", "/admin/mods/library"],
    ["DELETE", "/admin/mods/library/a/1"],
    ["GET", "/admin/mods/server/Srv"],
    ["POST", "/admin/mods/server/Srv/enable"],
    ["POST", "/admin/mods/server/Srv/disable"],
    ["POST", "/admin/mods/server/Srv/adopt"],
    ["POST", "/admin/mods/server/Srv/pending/apply"],
    ["POST", "/admin/mods/server/Srv/pending/cancel"],
  ]) {
    const res = await fetch(`${base}${url}`, { method });
    assert.equal(res.status, 401, `${method} ${url}`);
  }
});

test("the library name is no server", async () => {
  assert.equal((await call("GET", "/admin/mods/server/_mod-library")).status, 400);
  assert.equal((await call("GET", "/admin/mods/server/_MOD-LIBRARY")).status, 400);
  assert.equal((await call("GET", "/admin/restart/_mod-library")).status, 400);
});

test("switch on, look at the state, switch off", async () => {
  addVersion("alpha", "1", { "Mods/tech/Alpha/a.lua": "a" });
  let res = await call("GET", "/admin/mods/library");
  assert.deepEqual((await res.json()).mods.map((m) => m.id), ["alpha"]);

  res = await call("POST", "/admin/mods/server/Srv/enable", { modId: "alpha", version: "1", requestedBy: "tester" });
  assert.equal(res.status, 200);
  assert.equal(fs.lstatSync(path.join(root, "Srv", "Mods", "tech", "Alpha")).isSymbolicLink(), true);

  res = await call("GET", "/admin/mods/server/Srv");
  const state = await res.json();
  assert.deepEqual(state.enabled.map((e) => [e.modId, e.version]), [["alpha", "1"]]);
  assert.ok(state.changedAt > 0);

  res = await call("POST", "/admin/mods/server/Srv/disable", { modId: "alpha" });
  assert.equal(res.status, 200);
  assert.equal(fs.existsSync(path.join(root, "Srv", "Mods")), false);
});

test("failures come back with a status and a code", async () => {
  addVersion("beta", "1", { "Mods/tech/Beta/a.lua": "a" });
  addVersion("gamma", "1", { "Mods/tech/Beta/b.lua": "b" });
  assert.equal((await call("POST", "/admin/mods/server/Srv/enable", { modId: "../x", version: "1" })).status, 400);
  assert.equal((await call("POST", "/admin/mods/server/Srv/enable", { modId: "ghost", version: "1" })).status, 404);
  assert.equal((await call("POST", "/admin/mods/server/Srv/enable", {})).status, 400);
  assert.equal((await call("POST", "/admin/mods/server/Srv/disable", { modId: "beta" })).status, 409);
  await call("POST", "/admin/mods/server/Srv/enable", { modId: "beta", version: "1" });
  const conflict = await call("POST", "/admin/mods/server/Srv/enable", { modId: "gamma", version: "1" });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).code, "conflict");
  assert.equal((await call("DELETE", "/admin/mods/library/beta/1")).status, 409);
  assert.equal((await call("DELETE", "/admin/mods/library/beta")).status, 409);
  await call("POST", "/admin/mods/server/Srv/disable", { modId: "beta" });
  assert.equal((await call("DELETE", "/admin/mods/library/beta/1")).status, 200);
  assert.equal((await call("DELETE", "/admin/mods/library/beta/1")).status, 404);
});

test("adopt moves a hand-installed folder into the library", async () => {
  fs.mkdirSync(path.join(root, "Srv", "Mods", "tech", "ByHand"), { recursive: true });
  fs.writeFileSync(path.join(root, "Srv", "Mods", "tech", "ByHand", "x.lua"), "x");
  let state = await (await call("GET", "/admin/mods/server/Srv")).json();
  assert.deepEqual(state.handInstalled.map((h) => h.rel), ["Mods/tech/ByHand"]);
  const res = await call("POST", "/admin/mods/server/Srv/adopt", { rel: "Mods/tech/ByHand" });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).modId, "ByHand");
  state = await (await call("GET", "/admin/mods/server/Srv")).json();
  assert.deepEqual(state.handInstalled, []);
  assert.equal((await call("POST", "/admin/mods/server/Srv/adopt", { rel: "Config/x/y" })).status, 400);
});

test("a folder the server holds is staged, applied later, and cancelled through the routes", async () => {
  const folder = path.join(root, "Srv", "Mods", "aircraft", "BO105");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "x.lua"), "x");
  const original = fsp.rename;
  let locked = true;
  mock.method(fsp, "rename", async (from, to) => {
    if (locked && path.resolve(from) === path.resolve(folder)) throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    return original(from, to);
  });
  try {
    // case: the server holds the folder, the answer says staged and the folder stays
    let res = await call("POST", "/admin/mods/server/Srv/adopt", { rel: "Mods/aircraft/BO105" });
    assert.equal(res.status, 200);
    const staged = await res.json();
    assert.deepEqual([staged.staged, staged.modId], [true, "BO105"]);
    assert.equal(fs.lstatSync(folder).isSymbolicLink(), false);
    let state = await (await call("GET", "/admin/mods/server/Srv")).json();
    assert.deepEqual(state.pending.map((p) => p.rels), [["Mods/aircraft/BO105"]]);
    assert.deepEqual(state.handInstalled, []);
    // case: still held, applying keeps it waiting with the reason
    res = await call("POST", "/admin/mods/server/Srv/pending/apply", { requestedBy: "tester" });
    assert.equal(res.status, 200);
    const still = await res.json();
    assert.deepEqual([still.done.length, still.waiting.length], [0, 1]);
    assert.match(still.waiting[0].lastError, /in use/);
    // case: the after-stop work of a restart is the same apply, it reports the counts
    assert.deepEqual(await app.locals.afterServerStop("Srv"), { done: 0, waiting: 1 });
    assert.deepEqual(await app.locals.afterServerStop("../x"), { done: 0, waiting: 0 });
    // case: nothing waits for an unknown folder
    assert.equal((await call("POST", "/admin/mods/server/Srv/pending/cancel", { rel: "Mods/aircraft/Other" })).status, 404);
    // case: the server is down, the move runs
    locked = false;
    assert.deepEqual(await app.locals.afterServerStop("Srv"), { done: 1, waiting: 0 });
  } finally {
    fsp.rename.mock.restore();
  }
  assert.equal(fs.lstatSync(folder).isSymbolicLink(), true);
  const state = await (await call("GET", "/admin/mods/server/Srv")).json();
  assert.deepEqual(state.pending, []);
  // case: a cancel after the move finds nothing
  assert.equal((await call("POST", "/admin/mods/server/Srv/pending/cancel", { rel: "Mods/aircraft/BO105" })).status, 404);
});

test("a staged folder can be cancelled and the pending routes refuse an unknown server", async () => {
  const folder = path.join(root, "Srv", "CoreMods", "aircraft", "BO105");
  fs.mkdirSync(folder, { recursive: true });
  const original = fsp.rename;
  mock.method(fsp, "rename", async (from, to) => {
    if (path.resolve(from) === path.resolve(folder)) throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
    return original(from, to);
  });
  try {
    assert.equal((await (await call("POST", "/admin/mods/server/Srv/adopt", { rel: "CoreMods/aircraft/BO105", modId: "BO105_core" })).json()).staged, true);
  } finally {
    fsp.rename.mock.restore();
  }
  const res = await call("POST", "/admin/mods/server/Srv/pending/cancel", { rel: "CoreMods/aircraft/BO105" });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).modId, "BO105_core");
  assert.equal(fs.existsSync(folder), true, "the folder is untouched");
  assert.equal((await call("POST", "/admin/mods/server/Nope/pending/apply")).status, 404);
  assert.equal((await call("POST", "/admin/mods/server/Nope/pending/cancel", { rel: "a" })).status, 404);
});

test("the rename route needs the token, sets the name and answers 400 and 404 for a bad name and a missing mod", async () => {
  assert.equal((await fetch(`${base}/admin/mods/library/alpharen/rename`, { method: "POST" })).status, 401);
  addVersion("alpharen", "1", { "Mods/tech/AlphaRen/a.lua": "a" });
  let res = await call("POST", "/admin/mods/library/alpharen/rename", { name: "Alpha Renamed", requestedBy: "tester" });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).name, "Alpha Renamed");
  const mods = (await (await call("GET", "/admin/mods/library")).json()).mods;
  assert.equal(mods.find((m) => m.id === "alpharen").name, "Alpha Renamed");
  assert.equal((await call("POST", "/admin/mods/library/alpharen/rename", { name: "" })).status, 400);
  assert.equal((await call("POST", "/admin/mods/library/ghostmod/rename", { name: "x" })).status, 404);
});

test("the adopt route takes a list of folders and moves them as one mod", async () => {
  for (const rel of ["Mods/aircraft/Multi", "CoreMods/aircraft/Multi"]) {
    fs.mkdirSync(path.join(root, "Srv", ...rel.split("/")), { recursive: true });
    fs.writeFileSync(path.join(root, "Srv", ...rel.split("/"), "x.lua"), rel);
  }
  const res = await call("POST", "/admin/mods/server/Srv/adopt", { rels: ["Mods/aircraft/Multi", "CoreMods/aircraft/Multi"], modId: "Multi" });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).modId, "Multi");
  for (const rel of ["Mods/aircraft/Multi", "CoreMods/aircraft/Multi"]) assert.equal(fs.lstatSync(path.join(root, "Srv", ...rel.split("/"))).isSymbolicLink(), true);
  assert.equal(fs.existsSync(path.join(root, "_mod-library", "Multi", "versions", "1", "CoreMods", "aircraft", "Multi", "x.lua")), true);
  assert.equal((await call("POST", "/admin/mods/server/Srv/adopt", { rels: [] })).status, 400);
});

test("the merge route needs the token and answers with the right status for each refusal", async () => {
  assert.equal((await fetch(`${base}/admin/mods/library/mrg_b/merge`, { method: "POST" })).status, 401);
  addVersion("mrg_a", "1", { "Mods/tech/MrgA/a.lua": "a" });
  addVersion("mrg_b", "1", { "CoreMods/x/MrgB/b.lua": "b" });
  const merge = (extra = {}) => call("POST", "/admin/mods/library/mrg_b/merge", { version: "1", targetId: "mrg_a", targetVersion: "1", requestedBy: "tester", ...extra });
  assert.equal((await merge({ targetId: "mrg_b" })).status, 400);
  assert.equal((await merge({ targetVersion: "9" })).status, 404);
  assert.equal((await merge({ version: undefined })).status, 400);
  const res = await merge();
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual([body.targetId, body.sourceRemoved], ["mrg_a", true]);
  assert.equal(fs.existsSync(path.join(root, "_mod-library", "mrg_a", "versions", "1", "CoreMods", "x", "MrgB", "b.lua")), true);
  assert.equal(fs.existsSync(path.join(root, "_mod-library", "mrg_b")), false);
  assert.equal((await merge()).status, 404, "a second merge finds no source");
});

test("the folder route needs the token, moves a folder and answers 400, 404 and 409 for its refusals", async () => {
  assert.equal((await fetch(`${base}/admin/mods/library/fold_a/1/folder`, { method: "POST" })).status, 401);
  addVersion("fold_a", "1", { "Mods/tech/FoldA/a.lua": "a", "Mods/aircraft/Taken/t.lua": "t" });
  const move = (extra = {}) => call("POST", "/admin/mods/library/fold_a/1/folder", { from: "Mods/tech/FoldA", to: "CoreMods/aircraft/FoldA", requestedBy: "tester", ...extra });
  assert.equal((await move({ to: "Config/x/y" })).status, 400);
  assert.equal((await move({ from: "Mods/tech/Nope" })).status, 404);
  assert.equal((await move({ to: "Mods/aircraft/Taken" })).status, 409);
  const res = await move();
  assert.equal(res.status, 200);
  assert.equal(fs.existsSync(path.join(root, "_mod-library", "fold_a", "versions", "1", "CoreMods", "aircraft", "FoldA", "a.lua")), true);
  const library = await (await call("GET", "/admin/mods/library")).json();
  assert.deepEqual(library.mods.find((m) => m.id === "fold_a").versions[0].folders, ["Mods/aircraft/Taken", "CoreMods/aircraft/FoldA"]);
});
