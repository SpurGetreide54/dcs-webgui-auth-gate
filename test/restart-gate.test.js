const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");

// a fresh sqlite path and log path under the os temp dir
const tag = crypto.randomBytes(6).toString("hex");
const sqlitePath = path.join(os.tmpdir(), `auth-gate-test-restart-${tag}.sqlite`);
const logPath = path.join(os.tmpdir(), `auth-gate-test-restart-log-${tag}.log`);
const AGENT_TOKEN = "restart-gate-agent-token";

// what the stand-in agent answers, set per test
let agentCalls = [];
let agentStatus = { state: "idle" };
let agentStatusCode = 200;
let agentPostReply = () => ({ code: 202, body: { state: "counting" } });
let agentCancelReply = () => ({ code: 200, body: { state: "cancelled" } });

let agent, app, db, auth, serversDb, settings, server, base;

// reads a request body fully
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

// makes an admin with a session and returns its cookie
function makeAdmin(username, { site = false } = {}) {
  const id = db.prepare("INSERT INTO admins (username, password_hash, can_manage_accounts) VALUES (?, 'x', ?)").run(username, site ? 1 : 0).lastInsertRowid;
  return { id, cookie: `dcs_session=${auth.createSession(id)}` };
}

// posts a form, follows the redirect with the flash cookie, returns the page text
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
  return { res, follow, text: await follow.text() };
}

const getPage = async (url, cookie) => {
  const res = await fetch(`${base}${url}`, { headers: { Cookie: cookie }, redirect: "manual" });
  return { res, text: await res.text() };
};

// only the calls that change something, the page reads also ask for the status and the state
const postCalls = () => agentCalls.filter((c) => c.method === "POST" && c.url !== "/admin/status");
const restartCalls = () => agentCalls.filter((c) => c.method === "POST" && /^\/admin\/restart\/[^/]+$/.test(c.url));
const GOOD = { delay: "10", warn: "Restart in {time}.", now: "Going down.", cancelled: "Never mind." };

test.before(async () => {
  agent = http.createServer(async (req, res) => {
    const raw = await readBody(req);
    agentCalls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
    let reply;
    if (req.method === "GET") reply = { code: agentStatusCode, body: agentStatus };
    else if (req.url.endsWith("/cancel")) reply = agentCancelReply();
    else reply = agentPostReply();
    res.writeHead(reply.code, { "Content-Type": "application/json" });
    res.end(JSON.stringify(reply.body));
  });
  await new Promise((resolve) => agent.listen(0, "127.0.0.1", resolve));

  process.env.SQLITE_PATH = sqlitePath;
  process.env.COOKIE_SECURE = "false";
  process.env.MISSION_AGENT_URL = `http://127.0.0.1:${agent.address().port}`;
  process.env.MISSION_AGENT_TOKEN = AGENT_TOKEN;
  process.env.AUTH_GATE_LOG_PATH = logPath;
  process.env.ACTIVE_SLOT_PATH = path.join(os.tmpdir(), `auth-gate-test-restart-slot-${tag}`);
  app = require("../src/server");
  db = require("../src/db");
  auth = require("../src/auth");
  serversDb = require("../src/servers");
  settings = require("../src/settings");
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.on("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  for (const [slug, name] of [["one", "Server One"], ["two", "Server Two"], ["three", "Server Three"]]) {
    db.prepare("INSERT INTO servers (slug, name, instance_name) VALUES (?, ?, ?)").run(slug, name, `inst_${slug}`);
  }
});

test.beforeEach(() => {
  agentCalls = [];
  agentStatus = { state: "idle" };
  agentStatusCode = 200;
  agentPostReply = () => ({ code: 202, body: { state: "counting" } });
  agentCancelReply = () => ({ code: 200, body: { state: "cancelled" } });
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => agent.close(resolve));
  db.close();
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(sqlitePath + suffix, { force: true });
  for (const suffix of ["", ".1"]) fs.rmSync(logPath + suffix, { force: true });
});

const serverId = (slug) => serversDb.getServerBySlug(slug).id;

test("only an account with the restart permission on that server reaches the page", async () => {
  const noPerm = makeAdmin("restart-none");
  const modsOnly = makeAdmin("restart-modsonly");
  const missionsOnly = makeAdmin("restart-missionsonly");
  const otherServer = makeAdmin("restart-otherserver");
  serversDb.setPermission(modsOnly.id, serverId("one"), "mods", true);
  serversDb.setPermission(missionsOnly.id, serverId("one"), "view", true);
  serversDb.setPermission(otherServer.id, serverId("two"), "restart", true);

  for (const who of [noPerm, modsOnly, missionsOnly, otherServer]) {
    assert.equal((await getPage("/s/one/restart", who.cookie)).res.status, 403);
    const post = await fetch(`${base}/s/one/restart`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: who.cookie },
      body: new URLSearchParams(GOOD),
      redirect: "manual",
    });
    assert.equal(post.status, 403);
    const cancel = await fetch(`${base}/s/one/restart/cancel`, { method: "POST", headers: { Cookie: who.cookie }, redirect: "manual" });
    assert.equal(cancel.status, 403);
  }
  assert.equal(agentCalls.length, 0, "a refused request must never reach the agent");
  // without a session the page redirects to the login
  const anon = await fetch(`${base}/s/one/restart`, { redirect: "manual" });
  assert.equal(anon.status, 302);
});

test("the dashboard links Restart only where the restart permission is held", async () => {
  const admin = makeAdmin("restart-dash");
  serversDb.setPermission(admin.id, serverId("one"), "restart", true);
  serversDb.setPermission(admin.id, serverId("two"), "view", true);
  const { text } = await getPage("/", admin.cookie);
  assert.match(text, /href="\/s\/one\/restart"/);
  assert.doesNotMatch(text, /href="\/s\/two\/restart"/);
});

test("the page shows the red button, the saved texts and only the other servers the account may restart", async () => {
  const admin = makeAdmin("restart-page");
  serversDb.setPermission(admin.id, serverId("one"), "restart", true);
  serversDb.setPermission(admin.id, serverId("two"), "restart", true);
  serversDb.setPermission(admin.id, serverId("three"), "view", true);
  const { res, text } = await getPage("/s/one/restart", admin.cookie);
  assert.equal(res.status, 200);
  assert.match(text, /class="destructive" id="restart-open"/);
  assert.match(text, /value="Server restart in \{time\}\."/);
  assert.match(text, /name="also" value="two"/);
  assert.doesNotMatch(text, /name="also" value="three"/);
  assert.doesNotMatch(text, /name="also" value="one"/);
  assert.equal(agentCalls[0].url, "/admin/restart/inst_one");
  assert.equal(agentCalls[0].auth, `Bearer ${AGENT_TOKEN}`);
});

test("a good request reaches the agent with the delay, the texts and who asked, and saves the texts", async () => {
  const admin = makeAdmin("restart-go");
  serversDb.setPermission(admin.id, serverId("one"), "restart", true);
  const { res, text } = await postForm("/s/one/restart", GOOD, admin.cookie);
  assert.equal(res.status, 302);
  assert.match(text, /scheduled in 10 minute\(s\) for Server One/);
  const calls = restartCalls();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/admin/restart/inst_one");
  assert.deepEqual(calls[0].body, {
    delayMinutes: 10,
    texts: { warn: "Restart in {time}.", now: "Going down.", cancelled: "Never mind." },
    requestedBy: "restart-go",
  });
  // the edit is the new default on the next visit
  assert.match((await getPage("/s/one/restart", admin.cookie)).text, /value="Going down\."/);
});

test("a delay of zero is accepted and says started", async () => {
  const admin = makeAdmin("restart-zero");
  serversDb.setPermission(admin.id, serverId("one"), "restart", true);
  const { text } = await postForm("/s/one/restart", { ...GOOD, delay: "0" }, admin.cookie);
  assert.match(text, /Restart started for Server One/);
  assert.equal(restartCalls()[0].body.delayMinutes, 0);
});

test("a delay outside 0 to 240 or not a whole number, and a bad chat line, never reach the agent", async () => {
  const admin = makeAdmin("restart-bad");
  serversDb.setPermission(admin.id, serverId("one"), "restart", true);
  for (const delay of ["-1", "241", "1.5", "abc", "", "1e2", " 5", "9999"]) {
    const { text } = await postForm("/s/one/restart", { ...GOOD, delay }, admin.cookie);
    assert.match(text, /whole number from 0 to 240/, `delay '${delay}'`);
  }
  for (const [field, value] of [["warn", ""], ["now", "   "], ["cancelled", "x".repeat(201)], ["warn", "two\nlines"]]) {
    const { text } = await postForm("/s/one/restart", { ...GOOD, [field]: value }, admin.cookie);
    assert.match(text, /texts\./, `${field} '${value.slice(0, 10)}'`);
  }
  assert.equal(postCalls().length, 0);
});

test("an extra server the account may not restart refuses the whole request", async () => {
  const admin = makeAdmin("restart-greedy");
  serversDb.setPermission(admin.id, serverId("one"), "restart", true);
  serversDb.setPermission(admin.id, serverId("three"), "view", true);
  for (const also of ["three", "nonexistent"]) {
    const { text } = await postForm("/s/one/restart", { ...GOOD, also }, admin.cookie);
    assert.match(text, /Nothing was restarted/);
  }
  assert.equal(postCalls().length, 0, "not even the allowed server may start");
});

test("extra servers the account may restart are started too, once each", async () => {
  const admin = makeAdmin("restart-multi");
  serversDb.setPermission(admin.id, serverId("one"), "restart", true);
  serversDb.setPermission(admin.id, serverId("two"), "restart", true);
  const { text } = await postForm("/s/one/restart", { ...GOOD, also: ["two", "two", "one"] }, admin.cookie);
  assert.match(text, /Server One, Server Two/);
  assert.deepEqual(restartCalls().map((c) => c.url).sort(), ["/admin/restart/inst_one", "/admin/restart/inst_two"]);
});

test("a refusal from the agent is shown with its reason, and a partial batch says what did start", async () => {
  const admin = makeAdmin("restart-refused");
  serversDb.setPermission(admin.id, serverId("one"), "restart", true);
  serversDb.setPermission(admin.id, serverId("two"), "restart", true);
  agentPostReply = () => ({ code: 409, body: { error: "A restart is already in progress for this server." } });
  const { text } = await postForm("/s/one/restart", GOOD, admin.cookie);
  assert.match(text, /Not started: Server One: A restart is already in progress/);

  // the second server is refused, the first one starts
  agentCalls = [];
  agentPostReply = () =>
    agentCalls.length === 1 ? { code: 202, body: {} } : { code: 409, body: { error: "No running server was found." } };
  const partial = await postForm("/s/one/restart", { ...GOOD, also: "two" }, admin.cookie);
  assert.match(partial.text, /scheduled in 10 minute\(s\) for Server One/);
  assert.match(partial.text, /Not started: Server Two: No running server was found/);
});

test("an agent that predates restarts is named in the page and in a refused request", async () => {
  const admin = makeAdmin("restart-old");
  serversDb.setPermission(admin.id, serverId("one"), "restart", true);
  agentStatusCode = 404;
  const page = await getPage("/s/one/restart", admin.cookie);
  assert.match(page.text, /too old for restarts/);
  assert.doesNotMatch(page.text, /id="restart-open"/, "no button when the agent cannot do it");
  agentPostReply = () => ({ code: 404, body: {} });
  const { text } = await postForm("/s/one/restart", GOOD, admin.cookie);
  assert.match(text, /agent is too old for restarts/);
});

test("an agent that cannot be reached is shown on the page and for a request", async () => {
  const admin = makeAdmin("restart-down");
  serversDb.setPermission(admin.id, serverId("one"), "restart", true);
  const real = process.env.MISSION_AGENT_URL;
  // a port nothing listens on
  process.env.MISSION_AGENT_URL = "http://127.0.0.1:1";
  try {
    const page = await getPage("/s/one/restart", admin.cookie);
    assert.match(page.text, /Could not reach the mission agent/);
    assert.doesNotMatch(page.text, /id="restart-open"/);
    const { text } = await postForm("/s/one/restart", GOOD, admin.cookie);
    assert.match(text, /could not reach the mission agent/);
  } finally {
    process.env.MISSION_AGENT_URL = real;
  }
});

test("the page follows the agent's state: counting shows cancel, a result shows its text", async () => {
  const admin = makeAdmin("restart-states");
  serversDb.setPermission(admin.id, serverId("one"), "restart", true);

  agentStatus = { state: "counting", secondsLeft: 125, requestedBy: "someone" };
  let { text } = await getPage("/s/one/restart", admin.cookie);
  assert.match(text, /2m 05s/);
  assert.match(text, /action="\/s\/one\/restart\/cancel"/);
  assert.doesNotMatch(text, /id="restart-open"/, "no second countdown can be started from the page");

  agentStatus = { state: "restarting" };
  text = (await getPage("/s/one/restart", admin.cookie)).text;
  assert.match(text, /Stopping the server now/);

  agentStatus = { state: "restarted", result: "Stopped process 41. The scheduled task starts the server again." };
  text = (await getPage("/s/one/restart", admin.cookie)).text;
  assert.match(text, /Stopped process 41/);
  assert.match(text, /id="restart-open"/);

  agentStatus = { state: "failed", result: "<b>No running server</b>" };
  text = (await getPage("/s/one/restart", admin.cookie)).text;
  assert.match(text, /Last restart failed: &lt;b&gt;No running server/, "the agent's text is escaped");
});

test("cancel goes to the agent with who asked, and a refusal is shown", async () => {
  const admin = makeAdmin("restart-cancel");
  serversDb.setPermission(admin.id, serverId("one"), "restart", true);
  const cancelled = await postForm("/s/one/restart/cancel", {}, admin.cookie);
  assert.match(cancelled.text, /The restart was cancelled/);
  const call = agentCalls.find((c) => c.url === "/admin/restart/inst_one/cancel");
  assert.deepEqual(call.body, { requestedBy: "restart-cancel" });

  agentCancelReply = () => ({ code: 409, body: { error: "There is no countdown to cancel." } });
  const refused = await postForm("/s/one/restart/cancel", {}, admin.cookie);
  assert.match(refused.text, /There is no countdown to cancel/);
});
