const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");

const TOKEN = "link-routes-token";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "link-routes-"));
process.env.AGENT_PORT = "0";
process.env.MISSION_AGENT_TOKEN = TOKEN;
process.env.DCS_SAVED_GAMES_ROOT = root;
process.env.AGENT_LOG_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "link-routes-log-")), "agent.log");

const app = require("../src/agent");
const { createInstallManager } = require("../src/modInstall");
const { createLinkJob } = require("../src/modLinkJob");
const realSevenZip = require("../src/sevenZip");

const GIB = 1024 * 1024 * 1024;
let server, base, archiveServer, archiveOrigin;
const headers = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };
const call = (method, url, body) => fetch(`${base}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });

// a stand-in for 7-Zip, an archive is a json file naming its files
const fakeSevenZip = {
  hasArchiveExtension: realSevenZip.hasArchiveExtension,
  async listArchive(file) {
    return { ok: true, totalSize: 100, fileCount: Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).files).length };
  },
  async extractArchive(file, dest) {
    for (const [rel, text] of Object.entries(JSON.parse(fs.readFileSync(file, "utf8")).files)) {
      fs.mkdirSync(path.dirname(path.join(dest, rel)), { recursive: true });
      fs.writeFileSync(path.join(dest, rel), text);
    }
    return { ok: true };
  },
};

test.before(async () => {
  const manager = createInstallManager({ savedGamesRoot: root, sevenZip: fakeSevenZip, freeBytes: async () => 100 * GIB });
  app.locals.installManager = manager;
  app.locals.linkJob = createLinkJob({ installManager: manager, maxBytes: 1e6, options: { allowHttp: true, allowPrivate: true }, pollMs: 10 });
  const body = Buffer.from(JSON.stringify({ files: { "Linked/entry.lua": "e" } }));
  archiveServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Length": body.length });
    res.end(body);
  });
  await new Promise((resolve) => archiveServer.listen(0, "127.0.0.1", resolve));
  archiveOrigin = `http://127.0.0.1:${archiveServer.address().port}`;
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.on("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => {
  server.close();
  archiveServer.close();
});

test("the link routes need the token", async () => {
  assert.equal((await fetch(`${base}/admin/mods/install/link`)).status, 401);
  assert.equal((await fetch(`${base}/admin/mods/install/link`, { method: "POST" })).status, 401);
});

test("a link is refused without an open install, and a bad link with 400", async () => {
  const none = await call("POST", "/admin/mods/install/link", { link: `${archiveOrigin}/Linked.zip` });
  assert.equal(none.status, 409);
  assert.equal((await none.json()).code, "no-job");
  await call("POST", "/admin/mods/install", { requestedBy: "tester" });
  assert.equal((await call("POST", "/admin/mods/install/link", { link: "nonsense" })).status, 400);
  assert.equal((await call("POST", "/admin/mods/install/link", {})).status, 400);
});

test("a link is downloaded in the background and shows up as a part of the install", async () => {
  assert.equal((await call("POST", "/admin/mods/install/link", { link: `${archiveOrigin}/Linked.zip` })).status, 200);
  await app.locals.linkJob.idle();
  await app.locals.installManager.idle();
  assert.equal((await (await call("GET", "/admin/mods/install/link")).json()).state, "done");
  const install = await (await call("GET", "/admin/mods/install")).json();
  assert.equal(install.state, "review");
  assert.equal(install.parts[0].name, "Linked.zip");
});

test("cancelling the install also resets the link state", async () => {
  assert.equal((await call("POST", "/admin/mods/install/cancel", {})).status, 200);
  assert.equal((await (await call("GET", "/admin/mods/install/link")).json()).state, "idle");
});
