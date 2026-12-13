const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");

const TOKEN = "restart-routes-token";
const savedGamesRoot = fs.mkdtempSync(path.join(os.tmpdir(), "restart-routes-"));
process.env.AGENT_PORT = "0";
process.env.MISSION_AGENT_TOKEN = TOKEN;
process.env.DCS_SAVED_GAMES_ROOT = savedGamesRoot;
process.env.AGENT_LOG_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "restart-routes-log-")), "agent.log");

const app = require("../src/agent");

let server, base, calls;
const headers = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };

// a stand-in manager that records what the routes hand it
function installFakeManager({ startResult, cancelResult } = {}) {
  calls = { start: [], cancel: [] };
  app.locals.restartManager = {
    start: async (args) => {
      calls.start.push(args);
      return startResult || { ok: true, status: { state: "counting", secondsLeft: args.delayMinutes * 60 } };
    },
    cancel: async (name, by) => {
      calls.cancel.push({ name, by });
      return cancelResult || { ok: true, status: { state: "cancelled" } };
    },
    status: (name) => ({ state: "idle", asked: name }),
  };
}

// writes one instance with a webgui port in its autoexec.cfg, or without
function makeInstance(name, { port } = {}) {
  const dir = path.join(savedGamesRoot, name, "Config");
  fs.mkdirSync(dir, { recursive: true });
  if (port) fs.writeFileSync(path.join(dir, "autoexec.cfg"), `webgui_port = ${port}\n`);
}

const post = (url, body, extra = {}) => fetch(`${base}${url}`, { method: "POST", headers, body: JSON.stringify(body), ...extra });

test.before(async () => {
  makeInstance("with_port", { port: 8091 });
  makeInstance("no_port");
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.on("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  installFakeManager();
});

test.after(() => server.close());

test("every restart route needs the bearer token", async () => {
  for (const [method, url] of [["GET", "/admin/restart/with_port"], ["POST", "/admin/restart/with_port"], ["POST", "/admin/restart/with_port/cancel"]]) {
    const res = await fetch(`${base}${url}`, { method });
    assert.equal(res.status, 401, `${method} ${url}`);
  }
  assert.equal(calls.start.length, 0);
});

test("a bad instance name is refused before anything runs", async () => {
  for (const name of ["..", "a%2Fb", "_mod-library%20x"]) {
    const res = await post(`/admin/restart/${name}`, { delayMinutes: 1 });
    assert.ok([400, 404].includes(res.status), `${name} answered ${res.status}`);
  }
  assert.equal(calls.start.length, 0);
});

test("the delay must be a whole number from 0 to 240", async () => {
  for (const delayMinutes of [-1, 241, 1.5, "5", null, undefined, NaN, 1e9]) {
    const res = await post("/admin/restart/with_port", { delayMinutes });
    assert.equal(res.status, 400, `delay ${String(delayMinutes)}`);
  }
  assert.equal(calls.start.length, 0);
  for (const delayMinutes of [0, 240]) {
    assert.equal((await post("/admin/restart/with_port", { delayMinutes })).status, 202, `delay ${delayMinutes}`);
  }
});

test("a chat line must be text of 1 to 200 characters without control characters", async () => {
  const bad = [
    { warn: "" },
    { warn: "   " },
    { warn: 5 },
    { now: "x".repeat(201) },
    { cancelled: "line one\nline two" },
    { warn: "tab\there" },
  ];
  for (const texts of bad) {
    const res = await post("/admin/restart/with_port", { delayMinutes: 1, texts });
    assert.equal(res.status, 400, JSON.stringify(texts));
  }
  assert.equal((await post("/admin/restart/with_port", { delayMinutes: 1, texts: "plain" })).status, 400);
  assert.equal((await post("/admin/restart/with_port", { delayMinutes: 1, texts: [] })).status, 400);
});

test("a server without a webgui_port is refused, the players could not be warned", async () => {
  installFakeManager();
  const res = await post("/admin/restart/no_port", { delayMinutes: 1 });
  assert.equal(res.status, 409);
  assert.match((await res.json()).error, /webgui_port/);
  assert.equal(calls.start.length, 0);
  // an instance folder that does not exist has no port either
  assert.equal((await post("/admin/restart/never_made", { delayMinutes: 1 })).status, 409);
});

test("a good request hands the manager the port from autoexec.cfg and the default texts", async () => {
  installFakeManager();
  const res = await post("/admin/restart/with_port", { delayMinutes: 5, requestedBy: "alice" });
  assert.equal(res.status, 202);
  assert.equal(calls.start.length, 1);
  const call = calls.start[0];
  assert.equal(call.instanceName, "with_port");
  assert.equal(call.port, 8091);
  assert.equal(call.delayMinutes, 5);
  assert.equal(call.requestedBy, "alice");
  assert.deepEqual(call.texts, {
    warn: "Server restart in {time}.",
    now: "Server is restarting now.",
    cancelled: "Server restart cancelled.",
  });
});

test("an edited chat line replaces only its own default, and is trimmed", async () => {
  installFakeManager();
  await post("/admin/restart/with_port", { delayMinutes: 1, texts: { warn: "  Restart in {time}!  " } });
  assert.equal(calls.start[0].texts.warn, "Restart in {time}!");
  assert.equal(calls.start[0].texts.now, "Server is restarting now.");
});

test("the name of who asked is cleaned before it reaches the log", async () => {
  installFakeManager();
  await post("/admin/restart/with_port", { delayMinutes: 1, requestedBy: "bad\nname\u0000" + "x".repeat(100) });
  assert.ok(!/[\u0000-\u001f]/.test(calls.start[0].requestedBy));
  assert.ok(calls.start[0].requestedBy.length <= 64);
  await post("/admin/restart/with_port", { delayMinutes: 1, requestedBy: 42 });
  assert.equal(calls.start[1].requestedBy, "unknown");
});

test("a refusal from the manager comes back as 409 with its reason", async () => {
  installFakeManager({ startResult: { ok: false, code: "busy", error: "A restart is already in progress for this server." } });
  const res = await post("/admin/restart/with_port", { delayMinutes: 1 });
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: "A restart is already in progress for this server.", code: "busy" });
  installFakeManager({ startResult: { ok: false, code: "lookup-failed", error: "could not list" } });
  assert.equal((await post("/admin/restart/with_port", { delayMinutes: 1 })).status, 500);
});

test("cancel and status reach the manager for the named instance", async () => {
  installFakeManager();
  const cancelRes = await post("/admin/restart/with_port/cancel", { requestedBy: "alice" });
  assert.equal(cancelRes.status, 200);
  assert.deepEqual(calls.cancel, [{ name: "with_port", by: "alice" }]);
  const statusRes = await fetch(`${base}/admin/restart/with_port`, { headers });
  assert.deepEqual(await statusRes.json(), { state: "idle", asked: "with_port" });

  installFakeManager({ cancelResult: { ok: false, code: "idle", error: "There is no countdown to cancel." } });
  assert.equal((await post("/admin/restart/with_port/cancel", {})).status, 409);
});
