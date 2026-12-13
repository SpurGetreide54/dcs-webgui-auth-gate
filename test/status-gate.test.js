const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");

const tag = crypto.randomBytes(6).toString("hex");
const sqlitePath = path.join(os.tmpdir(), `auth-gate-test-status-${tag}.sqlite`);
const logPath = path.join(os.tmpdir(), `auth-gate-test-status-log-${tag}.log`);
const AGENT_TOKEN = "status-gate-agent-token";

// what the stand-in agent answers, set per test
let agentCalls = [];
let agentReply = () => ({ code: 200, body: { statuses: {} } });

let agent, app, db, auth, serversDb, server, base;

// reads a request body fully
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

// makes an admin with a session and returns its cookie
function makeAdmin(username) {
  const id = db.prepare("INSERT INTO admins (username, password_hash, can_manage_accounts) VALUES (?, 'x', 0)").run(username).lastInsertRowid;
  return { id, cookie: `dcs_session=${auth.createSession(id)}` };
}

const get = (url, cookie) => fetch(`${base}${url}`, { headers: cookie ? { Cookie: cookie } : {}, redirect: "manual" });
const serverId = (slug) => serversDb.getServerBySlug(slug).id;
const running = { state: "running", color: "green", text: "Running", players: 3, maxPlayers: 16 };

test.before(async () => {
  agent = http.createServer(async (req, res) => {
    const raw = await readBody(req);
    agentCalls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
    const reply = agentReply(agentCalls.at(-1));
    res.writeHead(reply.code, { "Content-Type": "application/json" });
    res.end(JSON.stringify(reply.body));
  });
  await new Promise((resolve) => agent.listen(0, "127.0.0.1", resolve));

  process.env.SQLITE_PATH = sqlitePath;
  process.env.COOKIE_SECURE = "false";
  process.env.MISSION_AGENT_URL = `http://127.0.0.1:${agent.address().port}`;
  process.env.MISSION_AGENT_TOKEN = AGENT_TOKEN;
  process.env.AUTH_GATE_LOG_PATH = logPath;
  process.env.ACTIVE_SLOT_PATH = path.join(os.tmpdir(), `auth-gate-test-status-slot-${tag}`);
  app = require("../src/server");
  db = require("../src/db");
  auth = require("../src/auth");
  serversDb = require("../src/servers");
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.on("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  for (const [slug, name] of [["one", "Server One"], ["two", "Server Two"], ["three", "Server Three"]]) {
    db.prepare("INSERT INTO servers (slug, name, instance_name) VALUES (?, ?, ?)").run(slug, name, `inst_${slug}`);
  }
});

test.beforeEach(() => {
  agentCalls = [];
  agentReply = () => ({ code: 200, body: { statuses: {} } });
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => agent.close(resolve));
  db.close();
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(sqlitePath + suffix, { force: true });
  for (const suffix of ["", ".1"]) fs.rmSync(logPath + suffix, { force: true });
});

test("status.json needs a session", async () => {
  const res = await get("/status.json");
  assert.notEqual(res.status, 200);
  assert.equal(agentCalls.length, 0);
});

test("status.json asks the agent for the servers this account may see, keyed by slug", async () => {
  const admin = makeAdmin("status-two");
  serversDb.setPermission(admin.id, serverId("one"), "access", true);
  serversDb.setPermission(admin.id, serverId("two"), "access", true);
  agentReply = () => ({ code: 200, body: { statuses: { inst_one: running, inst_two: { state: "not-running", color: "red", text: "Not running", players: null, maxPlayers: null } } } });

  const res = await get("/status.json", admin.cookie);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = await res.json();
  assert.deepEqual(Object.keys(body.statuses).sort(), ["one", "two"]);
  assert.equal(body.statuses.one.color, "green");
  assert.equal(body.statuses.two.color, "red");
  assert.equal(agentCalls.length, 1);
  assert.equal(agentCalls[0].url, "/admin/status");
  assert.equal(agentCalls[0].auth, `Bearer ${AGENT_TOKEN}`);
  assert.deepEqual(agentCalls[0].body.instances.sort(), ["inst_one", "inst_two"]);
});

test("an account with no server gets an empty answer and the agent is not asked", async () => {
  const admin = makeAdmin("status-none");
  const body = await (await get("/status.json", admin.cookie)).json();
  assert.deepEqual(body.statuses, {});
  assert.equal(agentCalls.length, 0);
});

test("an old agent, a failing agent and a missing answer all show grey", async () => {
  const admin = makeAdmin("status-grey");
  serversDb.setPermission(admin.id, serverId("one"), "access", true);

  agentReply = () => ({ code: 404, body: {} });
  let body = await (await get("/status.json", admin.cookie)).json();
  assert.equal(body.statuses.one.color, "grey");
  assert.match(body.statuses.one.text, /update the agent/);

  agentReply = () => ({ code: 500, body: {} });
  body = await (await get("/status.json", admin.cookie)).json();
  assert.match(body.statuses.one.text, /answered 500/);

  agentReply = () => ({ code: 200, body: { statuses: {} } });
  body = await (await get("/status.json", admin.cookie)).json();
  assert.match(body.statuses.one.text, /no answer/);
});

test("the dashboard renders a dot and a count per server and loads the script", async () => {
  const admin = makeAdmin("status-dash");
  serversDb.setPermission(admin.id, serverId("one"), "access", true);
  serversDb.setPermission(admin.id, serverId("one"), "restart", true);
  const html = await (await get("/", admin.cookie)).text();
  assert.match(html, /class="server-row" data-slug="one"/);
  assert.match(html, /data-status-dot/);
  assert.match(html, /data-status-players/);
  assert.match(html, /fetch\("\/status\.json"/);
  assert.match(html, /href="\/s\/one\/restart"/);
  // the page asks the agent nothing itself
  assert.equal(agentCalls.length, 0);
});

test("the dashboard without servers has no script", async () => {
  const admin = makeAdmin("status-dash-none");
  const html = await (await get("/", admin.cookie)).text();
  assert.doesNotMatch(html, /status\.json/);
});

test("the stylesheet link carries a hash, so an update is not hidden by the cache", async () => {
  const admin = makeAdmin("status-style");
  const html = await (await get("/", admin.cookie)).text();
  assert.match(html, /href="\/assets\/style\.css\?v=[0-9a-f]{10}"/);
});
