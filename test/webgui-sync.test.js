const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const crypto = require("node:crypto");
const tar = require("tar");

// a fresh, unique sqlite path per test file, under the os temp dir
function tempSqlitePath(label) {
  return path.join(os.tmpdir(), `auth-gate-test-${label}-${crypto.randomBytes(6).toString("hex")}.sqlite`);
}

// delete a sqlite file and its wal/shm siblings
function cleanupSqlite(sqlitePath) {
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(sqlitePath + suffix, { force: true });
}

// pull just the cookie's own name=value out of a set-cookie header
function extractCookie(res) {
  const setCookie = res.headers.get("set-cookie");
  return setCookie ? setCookie.split(";")[0] : null;
}

// node's fetch() has no cookie jar, so a redirect's flash cookie never
// reaches the request it auto-follows, capture it and refetch by hand
async function postAndFollowFlash(url, options) {
  const res = await fetch(url, { ...options, redirect: "manual" });
  assert.equal(res.status, 302, `expected a redirect (PRG) from ${url}, got ${res.status}`);
  const flashCookie = extractCookie(res);
  const location = res.headers.get("location");
  const cookieHeader = [options.headers?.Cookie, flashCookie].filter(Boolean).join("; ");
  return fetch(new URL(location, url), { headers: { Cookie: cookieHeader } });
}

// tar up a directory's contents into an in-memory buffer
async function packDirToBuffer(dir) {
  const chunks = [];
  for await (const chunk of tar.c({ cwd: dir }, ["."])) chunks.push(chunk);
  return Buffer.concat(chunks);
}

const AGENT_TOKEN = "webgui-sync-agent-token";
const GOOD_INSTALL_PATH = "C:\\DCS\\install-with-webgui";
const BAD_INSTALL_PATH = "C:\\DCS\\install-missing-webgui";

let app, db, sqlitePath, webguiStaticPath, authGateLogPath;
let dummyAgent, dummyAgentPort;
let bundleTar, bundleRequests;

// set per test: when non-null, the dummy agent awaits this promise
// before answering a good-install-path bundle request, so a test can
// hold the first sync open while it fires a second one
let bundleResponseGate = null;

// a minimal http server standing in for the real mission-agent
function startDummyAgent() {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, "http://localhost");
      if (url.pathname !== "/dcs-install/webgui-bundle") {
        res.writeHead(404);
        return res.end("not found");
      }
      const installPath = url.searchParams.get("path");
      bundleRequests.push(installPath);

      if (installPath !== GOOD_INSTALL_PATH) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        return res.end(`No WebGUI folder found at ${installPath}\\WebGUI (index.html missing).`);
      }
      if (bundleResponseGate) await bundleResponseGate;
      res.writeHead(200, { "Content-Type": "application/x-tar" });
      res.end(bundleTar);
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

test.before(async () => {
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "webgui-sync-fixture-"));
  fs.mkdirSync(path.join(fixtureDir, "js"), { recursive: true });
  fs.writeFileSync(path.join(fixtureDir, "index.html"), "<html>synced dcs webgui</html>");
  fs.writeFileSync(path.join(fixtureDir, "js", "app.js"), "console.log('synced');");
  bundleTar = await packDirToBuffer(fixtureDir);
  fs.rmSync(fixtureDir, { recursive: true, force: true });

  dummyAgent = await startDummyAgent();
  dummyAgentPort = dummyAgent.address().port;

  sqlitePath = tempSqlitePath("webgui-sync");
  webguiStaticPath = fs.mkdtempSync(path.join(os.tmpdir(), "webgui-sync-static-"));
  process.env.SQLITE_PATH = sqlitePath;
  process.env.COOKIE_SECURE = "false";
  process.env.MISSION_AGENT_URL = `http://127.0.0.1:${dummyAgentPort}`;
  process.env.MISSION_AGENT_TOKEN = AGENT_TOKEN;
  process.env.WEBGUI_STATIC_PATH = webguiStaticPath;
  // requiring ../src/server installs appLog's console capture, same
  // reasoning as SQLITE_PATH above, just for the log file
  authGateLogPath = path.join(os.tmpdir(), `auth-gate-test-log-${crypto.randomBytes(6).toString("hex")}.log`);
  process.env.AUTH_GATE_LOG_PATH = authGateLogPath;

  app = require("../src/server");
  db = require("../src/db");
});

test.after(async () => {
  await new Promise((resolve) => dummyAgent.close(resolve));
  db.close();
  cleanupSqlite(sqlitePath);
  fs.rmSync(webguiStaticPath, { recursive: true, force: true });
  for (const suffix of ["", ".1"]) fs.rmSync(authGateLogPath + suffix, { force: true });
});

test("webgui-sync: syncs webgui-static/ from the selected server's DCS install", async () => {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.on("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  bundleRequests = [];

  try {
    const setupRes = await fetch(`${base}/setup`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "username=siteadmin&password=correct-horse-battery-staple",
      redirect: "manual",
    });
    const siteAdminCookie = extractCookie(setupRes);

    const insert = db
      .prepare("INSERT INTO servers (slug, name, instance_name, dcs_install_path) VALUES (?, ?, ?, ?)")
      .run("main", "Main Server", "Example_Community", GOOD_INSTALL_PATH);
    const serverId = insert.lastInsertRowid;

    // review page offers the server as a source
    const reviewRes = await fetch(`${base}/admin/servers/webgui-sync`, { headers: { Cookie: siteAdminCookie } });
    assert.equal(reviewRes.status, 200);
    const reviewHtml = await reviewRes.text();
    assert.match(reviewHtml, /Main Server/);

    // confirm: pulls the tar from the agent and replaces webgui-static/
    const syncRes = await postAndFollowFlash(`${base}/admin/servers/webgui-sync/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: siteAdminCookie },
      body: `server_id=${serverId}`,
    });
    const syncHtml = await syncRes.text();
    assert.match(syncHtml, /Synced webgui-static/);
    assert.deepEqual(bundleRequests, [GOOD_INSTALL_PATH]);

    assert.equal(fs.readFileSync(path.join(webguiStaticPath, "index.html"), "utf8"), "<html>synced dcs webgui</html>");
    assert.equal(fs.readFileSync(path.join(webguiStaticPath, "js", "app.js"), "utf8"), "console.log('synced');");
  } finally {
    server.close();
  }
});

test("webgui-sync: a backup cleanup failure after a successful swap still reports success, with a warning logged", async (t) => {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.on("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  bundleRequests = [];

  // pre-existing bundle, so the swap has an old backup dir to clean up
  fs.writeFileSync(path.join(webguiStaticPath, "index.html"), "<html>bundle before this sync</html>");

  const warn = t.mock.method(console, "warn");
  const realRm = fsp.rm;
  t.mock.method(fsp, "rm", (target, options) => {
    if (typeof target === "string" && target.includes(".swap-backup-")) {
      return Promise.reject(new Error("simulated backup cleanup failure"));
    }
    return realRm(target, options);
  });

  try {
    const loginRes = await fetch(`${base}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "username=siteadmin&password=correct-horse-battery-staple",
      redirect: "manual",
    });
    const siteAdminCookie = extractCookie(loginRes);

    const insert = db
      .prepare("INSERT INTO servers (slug, name, instance_name, dcs_install_path) VALUES (?, ?, ?, ?)")
      .run("backup-cleanup-fail", "Backup Cleanup Fail Server", "Example_BackupCleanupFail", GOOD_INSTALL_PATH);
    const serverId = insert.lastInsertRowid;

    const syncRes = await postAndFollowFlash(`${base}/admin/servers/webgui-sync/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: siteAdminCookie },
      body: `server_id=${serverId}`,
    });
    const syncHtml = await syncRes.text();
    assert.match(syncHtml, /Synced webgui-static/, "a backup cleanup failure must not make an already-successful swap look like a failed sync");
    assert.equal(
      fs.readFileSync(path.join(webguiStaticPath, "index.html"), "utf8"),
      "<html>synced dcs webgui</html>",
      "the new bundle must still be in place, regardless of the backup cleanup outcome"
    );
    assert.ok(
      warn.mock.calls.some((call) => String(call.arguments[0]).includes("Could not remove the old backup directory")),
      "the cleanup failure must still be logged, just not surfaced as a failed sync"
    );
  } finally {
    server.close();
  }
});

test("webgui-sync: an unreadable index.html after a successful swap still reports success, with the reload failure surfaced separately", async (t) => {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.on("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  bundleRequests = [];

  fs.writeFileSync(path.join(webguiStaticPath, "index.html"), "<html>bundle before this reload-failure sync</html>");

  const indexHtmlPath = path.join(webguiStaticPath, "index.html");
  const realReadFileSync = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (target, ...rest) => {
    if (target === indexHtmlPath) {
      const err = new Error("permission denied");
      err.code = "EACCES";
      throw err;
    }
    return realReadFileSync(target, ...rest);
  });

  try {
    const loginRes = await fetch(`${base}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "username=siteadmin&password=correct-horse-battery-staple",
      redirect: "manual",
    });
    const siteAdminCookie = extractCookie(loginRes);

    const insert = db
      .prepare("INSERT INTO servers (slug, name, instance_name, dcs_install_path) VALUES (?, ?, ?, ?)")
      .run("reload-fail", "Reload Fail Server", "Example_ReloadFail", GOOD_INSTALL_PATH);
    const serverId = insert.lastInsertRowid;

    const syncRes = await postAndFollowFlash(`${base}/admin/servers/webgui-sync/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: siteAdminCookie },
      body: `server_id=${serverId}`,
    });
    const syncHtml = await syncRes.text();
    assert.match(syncHtml, /Synced, but could not reload/, "an unreadable index.html after the swap must not read as a failed sync");
    assert.doesNotMatch(syncHtml, /Sync failed/);

    // the live files on disk are already the new bundle, the swap
    // itself never failed, only this process's in-memory reload did
    assert.equal(fs.readFileSync(path.join(webguiStaticPath, "js", "app.js"), "utf8"), "console.log('synced');");
  } finally {
    server.close();
  }
});

test("webgui-sync: a failed bundle fetch leaves the existing webgui-static/ untouched", async () => {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.on("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  bundleRequests = [];

  // pre-existing bundle, as if a previous sync already ran
  fs.writeFileSync(path.join(webguiStaticPath, "index.html"), "<html>pre-existing bundle</html>");

  try {
    const loginRes = await fetch(`${base}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "username=siteadmin&password=correct-horse-battery-staple",
      redirect: "manual",
    });
    const siteAdminCookie = extractCookie(loginRes);

    const insert = db
      .prepare("INSERT INTO servers (slug, name, instance_name, dcs_install_path) VALUES (?, ?, ?, ?)")
      .run("broken", "Broken Server", "Example_Broken", BAD_INSTALL_PATH);
    const serverId = insert.lastInsertRowid;

    const syncRes = await postAndFollowFlash(`${base}/admin/servers/webgui-sync/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: siteAdminCookie },
      body: `server_id=${serverId}`,
    });
    const syncHtml = await syncRes.text();
    assert.match(syncHtml, /Sync failed/);

    assert.equal(
      fs.readFileSync(path.join(webguiStaticPath, "index.html"), "utf8"),
      "<html>pre-existing bundle</html>",
      "a failed sync must not touch the existing bundle"
    );
  } finally {
    server.close();
  }
});

test("webgui-sync: rejects confirming without a server that has an install path set", async () => {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.on("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  bundleRequests = [];

  try {
    const loginRes = await fetch(`${base}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "username=siteadmin&password=correct-horse-battery-staple",
      redirect: "manual",
    });
    const siteAdminCookie = extractCookie(loginRes);

    const insert = db
      .prepare("INSERT INTO servers (slug, name, instance_name) VALUES (?, ?, ?)")
      .run("nopath", "No Path Server", "Example_NoPath");

    const res = await postAndFollowFlash(`${base}/admin/servers/webgui-sync/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: siteAdminCookie },
      body: `server_id=${insert.lastInsertRowid}`,
    });
    assert.match(await res.text(), /Pick a server that has a DCS install path set/);
    assert.equal(bundleRequests.length, 0, "must not call the agent for a server with no install path");
  } finally {
    server.close();
  }
});

test("webgui-sync: a second confirm while one is still running gets refused, without touching the filesystem", async () => {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.on("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  bundleRequests = [];

  let releaseGate;
  bundleResponseGate = new Promise((resolve) => {
    releaseGate = resolve;
  });

  try {
    const loginRes = await fetch(`${base}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "username=siteadmin&password=correct-horse-battery-staple",
      redirect: "manual",
    });
    const siteAdminCookie = extractCookie(loginRes);

    const insert = db
      .prepare("INSERT INTO servers (slug, name, instance_name, dcs_install_path) VALUES (?, ?, ?, ?)")
      .run("concurrent-sync", "Concurrent Sync Server", "Example_ConcurrentSync", GOOD_INSTALL_PATH);
    const serverId = insert.lastInsertRowid;

    // fired but not yet awaited: the dummy agent holds its response
    // open on bundleResponseGate, so this confirm is still in flight
    const firstSyncPromise = postAndFollowFlash(`${base}/admin/servers/webgui-sync/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: siteAdminCookie },
      body: `server_id=${serverId}`,
    });

    // wait for the first request to actually reach the agent before
    // firing the second, so this is a genuine overlap, not a race on connect
    while (bundleRequests.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));

    const secondSyncRes = await postAndFollowFlash(`${base}/admin/servers/webgui-sync/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: siteAdminCookie },
      body: `server_id=${serverId}`,
    });
    assert.match(await secondSyncRes.text(), /A sync is already running/);
    assert.deepEqual(bundleRequests, [GOOD_INSTALL_PATH], "the second confirm must never reach the agent at all");

    releaseGate();
    const firstSyncRes = await firstSyncPromise;
    assert.match(await firstSyncRes.text(), /Synced webgui-static/, "the first request must still complete normally once released");
  } finally {
    bundleResponseGate = null;
    server.close();
  }
});

// one case per kind of link a bundle could carry
for (const [kind, makeLink] of [
  ["symbolic", (dir) => fs.symlinkSync("index.html", path.join(dir, "linked.html"))],
  ["hard", (dir) => fs.linkSync(path.join(dir, "index.html"), path.join(dir, "linked.html"))],
]) {
  test(`webgui-sync: a bundle holding a ${kind} link fails and leaves webgui-static/ as it was`, async () => {
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.on("listening", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    bundleRequests = [];

    // a bundle that would replace index.html if it were accepted
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "webgui-sync-link-"));
    fs.writeFileSync(path.join(fixtureDir, "index.html"), "<html>bundle with a link</html>");
    makeLink(fixtureDir);
    const cleanBundle = bundleTar;
    bundleTar = await packDirToBuffer(fixtureDir);
    fs.rmSync(fixtureDir, { recursive: true, force: true });
    fs.writeFileSync(path.join(webguiStaticPath, "index.html"), "<html>already live</html>");

    try {
      const loginRes = await fetch(`${base}/login`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "username=siteadmin&password=correct-horse-battery-staple",
        redirect: "manual",
      });
      const siteAdminCookie = extractCookie(loginRes);
      const insert = db
        .prepare("INSERT INTO servers (slug, name, instance_name, dcs_install_path) VALUES (?, ?, ?, ?)")
        .run(`${kind}-link`, `${kind} link server`, `Example_${kind}_link`, GOOD_INSTALL_PATH);

      const syncRes = await postAndFollowFlash(`${base}/admin/servers/webgui-sync/confirm`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: siteAdminCookie },
        body: `server_id=${insert.lastInsertRowid}`,
      });

      assert.match(await syncRes.text(), /Sync failed: the bundle holds a link/);
      assert.equal(fs.readFileSync(path.join(webguiStaticPath, "index.html"), "utf8"), "<html>already live</html>");
      assert.ok(!fs.existsSync(path.join(webguiStaticPath, "linked.html")), "no part of the refused bundle may arrive");
    } finally {
      bundleTar = cleanBundle;
      server.close();
    }
  });
}

test("webgui-sync: a restricted (non-account-manager) admin can't reach the review page or trigger a sync", async () => {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.on("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  bundleRequests = [];

  try {
    const loginRes = await fetch(`${base}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "username=siteadmin&password=correct-horse-battery-staple",
      redirect: "manual",
    });
    const cookie = extractCookie(loginRes);

    const createRes = await fetch(`${base}/admin/accounts`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie },
      body: "username=restricted-webgui-sync&password=another-long-password",
      redirect: "manual",
    });
    assert.equal(createRes.status, 302);
    const restrictedLogin = await fetch(`${base}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "username=restricted-webgui-sync&password=another-long-password",
      redirect: "manual",
    });
    const restrictedCookie = extractCookie(restrictedLogin);

    const getRes = await fetch(`${base}/admin/servers/webgui-sync`, { headers: { Cookie: restrictedCookie } });
    assert.equal(getRes.status, 403);

    const postRes = await fetch(`${base}/admin/servers/webgui-sync/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: restrictedCookie },
      body: "server_id=1",
    });
    assert.equal(postRes.status, 403);
    assert.equal(bundleRequests.length, 0);
  } finally {
    server.close();
  }
});
