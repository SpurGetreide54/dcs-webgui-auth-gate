const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");

const TOKEN = "status-route-token";
process.env.AGENT_PORT = "0";
process.env.MISSION_AGENT_TOKEN = TOKEN;
process.env.DCS_SAVED_GAMES_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "status-route-"));
process.env.AGENT_LOG_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "status-route-log-")), "agent.log");

const app = require("../src/agent");

let server, base, asked;
const headers = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };
const post = (body, extra = {}) => fetch(`${base}/admin/status`, { method: "POST", headers, body: JSON.stringify(body), ...extra });

test.before(async () => {
  asked = [];
  app.locals.statusManager = {
    statuses: async (names) => {
      asked.push(names);
      return Object.fromEntries(names.map((name) => [name, { state: "running", color: "green", text: "Running" }]));
    },
  };
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.on("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => server.close());

test("the status route needs the bearer token", async () => {
  const res = await fetch(`${base}/admin/status`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(res.status, 401);
  assert.equal(asked.length, 0);
});

test("the status route answers with a status per name", async () => {
  const res = await post({ instances: ["Server_A", "Server_B"] });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(Object.keys(body.statuses), ["Server_A", "Server_B"]);
  assert.equal(body.statuses.Server_A.color, "green");
  assert.deepEqual(asked.at(-1), ["Server_A", "Server_B"]);
});

test("the status route refuses a bad body or a bad name", async () => {
  const before = asked.length;
  for (const body of [{}, { instances: "A" }, { instances: [1] }, { instances: ["../escape"] }, { instances: Array.from({ length: 101 }, (_, i) => `S${i}`) }]) {
    const res = await post(body);
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 40));
  }
  assert.equal(asked.length, before);
});

test("the real manager reads the port of an instance and says Not running without a process", async () => {
  const real = require("../src/instanceStatus").createStatusManager({
    listProcesses: async () => [],
    readPort: async () => 8091,
  });
  app.locals.statusManager = real;
  const res = await post({ instances: ["Server_A"] });
  assert.equal((await res.json()).statuses.Server_A.color, "red");
});
