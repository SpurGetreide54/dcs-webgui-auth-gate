const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");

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
