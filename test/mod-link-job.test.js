const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createInstallManager } = require("../src/modInstall");
const { createLinkJob } = require("../src/modLinkJob");
const realSevenZip = require("../src/sevenZip");

const GIB = 1024 * 1024 * 1024;
const OPTIONS = { allowHttp: true, allowPrivate: true };

// a stand-in for 7-Zip, an archive is a json file naming its files
const fakeSevenZip = {
  hasArchiveExtension: realSevenZip.hasArchiveExtension,
  async listArchive(archivePath) {
    const content = JSON.parse(fs.readFileSync(archivePath, "utf8"));
    return { ok: true, totalSize: 100, fileCount: Object.keys(content.files).length };
  },
  async extractArchive(archivePath, destDir) {
    const content = JSON.parse(fs.readFileSync(archivePath, "utf8"));
    for (const [rel, text] of Object.entries(content.files)) {
      fs.mkdirSync(path.dirname(path.join(destDir, rel)), { recursive: true });
      fs.writeFileSync(path.join(destDir, rel), text);
    }
    return { ok: true };
  },
};

// the body of a fake archive
const archiveBody = (name) => Buffer.from(JSON.stringify({ files: { [`${name}/entry.lua`]: "e" } }));

// a manager with a job already open
async function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mod-link-job-"));
  const manager = createInstallManager({ savedGamesRoot: root, sevenZip: fakeSevenZip, freeBytes: async () => 100 * GIB, now: () => 1000 });
  await manager.start({ requestedBy: "tester" });
  const job = createLinkJob({ installManager: manager, maxBytes: 1e6, options: OPTIONS, pollMs: 10 });
  return { manager, job };
}

// starts a server on a free port
async function serve(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { origin: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)), server };
}

// waits until a condition holds
async function until(check, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timeout");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// a fake nextcloud with the login flow, the file search and a folder of archives
function fakeNextcloud({ files, isDir = true, loginAfter = 2 }) {
  const log = { polls: 0, revoked: false, downloads: [] };
  let origin = "";
  const handler = (req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const basic = req.headers.authorization ? Buffer.from(req.headers.authorization.slice(6), "base64").toString() : "";
      const json = (status, obj) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.method === "POST" && req.url === "/index.php/login/v2") {
        return json(200, { poll: { token: "polltoken", endpoint: `${origin}/index.php/login/v2/poll` }, login: `${origin}/index.php/login/v2/flow/abc` });
      }
      if (req.url === "/index.php/login/v2/poll") {
        log.polls += 1;
        if (log.polls < loginAfter || body !== "token=polltoken") {
          res.writeHead(404);
          return res.end();
        }
        return json(200, { server: origin, loginName: "alice", appPassword: "apppass" });
      }
      if (req.method === "DELETE" && req.url === "/ocs/v2.php/core/apppassword") {
        log.revoked = basic === "alice:apppass" && req.headers["ocs-apirequest"] === "true";
        return json(200, {});
      }
      if (basic !== "alice:apppass") {
        res.writeHead(401);
        return res.end();
      }
      if (req.method === "SEARCH") {
        res.writeHead(207, { "Content-Type": "application/xml" });
        const kind = isDir ? "<d:resourcetype><d:collection/></d:resourcetype>" : "<d:resourcetype/>";
        const href = isDir ? "/remote.php/dav/files/alice/Mods%20Share/" : "/remote.php/dav/files/alice/Mods%20Share/" + encodeURIComponent(files[0].name);
        return res.end(`<d:multistatus xmlns:d="DAV:"><d:response><d:href>${href}</d:href><d:propstat><d:prop>${kind}</d:prop></d:propstat></d:response></d:multistatus>`);
      }
      if (req.method === "PROPFIND") {
        res.writeHead(207);
        const rows = files
          .map((f) => `<d:response><d:href>/remote.php/dav/files/alice/Mods%20Share/${encodeURIComponent(f.name)}</d:href><d:propstat><d:prop><d:getcontentlength>${f.body.length}</d:getcontentlength><d:resourcetype/></d:prop></d:propstat></d:response>`)
          .join("");
        return res.end(`<d:multistatus xmlns:d="DAV:"><d:response><d:href>/remote.php/dav/files/alice/Mods%20Share/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>${rows}</d:multistatus>`);
      }
      const requested = decodeURIComponent(req.url).split("/").pop();
      const file = files.find((f) => f.name === requested);
      if (req.method === "GET" && file) {
        log.downloads.push(file.name);
        res.writeHead(200, { "Content-Length": file.body.length });
        return res.end(file.body);
      }
      res.writeHead(404);
      res.end();
    });
  };
  return { handler, log, setOrigin: (o) => (origin = o) };
}

test("a plain link is downloaded and handed to the install job", async () => {
  const { manager, job } = await setup();
  const body = archiveBody("Plain");
  const srv = await serve((req, res) => {
    res.writeHead(200, { "Content-Length": body.length });
    res.end(body);
  });
  assert.equal(job.start({ link: `${srv.origin}/Plain.zip` }).ok, true);
  await job.idle();
  await manager.idle();
  await srv.close();
  assert.equal(job.status().state, "done");
  assert.equal(manager.status().state, "review");
  assert.equal(manager.status().parts[0].name, "Plain.zip");
});

test("a link needing a password is asked for once and works with it", async () => {
  const { manager, job } = await setup();
  const body = archiveBody("Locked");
  const srv = await serve((req, res) => {
    if (req.headers.authorization !== `Basic ${Buffer.from("u:p").toString("base64")}`) {
      res.writeHead(401);
      return res.end();
    }
    res.writeHead(200, { "Content-Length": body.length });
    res.end(body);
  });
  job.start({ link: `${srv.origin}/Locked.zip` });
  await job.idle();
  assert.deepEqual([job.status().state, job.status().needs, job.status().linkKind], ["needs", "password", "plain"]);
  job.start({ link: `${srv.origin}/Locked.zip`, user: "u", password: "p" });
  await job.idle();
  await manager.idle();
  await srv.close();
  assert.equal(job.status().state, "done");
});

test("a link is refused without an open install and while another link runs", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mod-link-job-"));
  const manager = createInstallManager({ savedGamesRoot: root, sevenZip: fakeSevenZip, freeBytes: async () => 100 * GIB });
  const job = createLinkJob({ installManager: manager, maxBytes: 1e6, options: OPTIONS, pollMs: 10 });
  assert.equal(job.start({ link: "https://example.org/a.zip" }).code, "no-job");
  await manager.start({ requestedBy: "t" });
  assert.equal(job.start({ link: "not a link" }).code, "bad-link");
  const srv = await serve(() => {});
  job.start({ link: `${srv.origin}/slow.zip` });
  assert.equal(job.start({ link: `${srv.origin}/other.zip` }).code, "busy");
  await job.cancel();
  srv.server.closeAllConnections();
  await srv.close();
});

test("a login link: the user logs in, the single archive is downloaded and the app password is revoked", async () => {
  const { manager, job } = await setup();
  const fake = fakeNextcloud({ files: [{ name: "BO 105.zip", body: archiveBody("BO105") }] });
  const srv = await serve(fake.handler);
  fake.setOrigin(srv.origin);
  job.start({ link: `${srv.origin}/f/2096370` });
  await until(() => job.status().state === "needs-login");
  assert.equal(job.status().loginUrl, `${srv.origin}/index.php/login/v2/flow/abc`);
  assert.equal(JSON.stringify(job.status()).includes("apppass"), false);
  await job.idle();
  await manager.idle();
  await srv.close();
  assert.equal(job.status().state, "done");
  assert.deepEqual(fake.log.downloads, ["BO 105.zip"]);
  assert.equal(fake.log.revoked, true);
  assert.equal(manager.status().parts[0].name, "BO 105.zip");
});

test("a login link to a folder with several archives asks for a choice, keeps the login, then revokes it", async () => {
  const { manager, job } = await setup();
  const fake = fakeNextcloud({
    files: [
      { name: "Mods.zip", body: archiveBody("A") },
      { name: "CoreMods.zip", body: archiveBody("B") },
    ],
    loginAfter: 1,
  });
  const srv = await serve(fake.handler);
  fake.setOrigin(srv.origin);
  job.start({ link: `${srv.origin}/f/2096370` });
  await job.idle();
  assert.deepEqual([job.status().state, job.status().needs], ["needs", "choice"]);
  assert.deepEqual(job.status().choices.sort(), ["CoreMods.zip", "Mods.zip"]);
  assert.equal(fake.log.revoked, false);
  job.start({ link: `${srv.origin}/f/2096370`, file: "CoreMods.zip" });
  await job.idle();
  await manager.idle();
  await srv.close();
  assert.equal(job.status().state, "done");
  assert.deepEqual(fake.log.downloads, ["CoreMods.zip"]);
  assert.equal(fake.log.revoked, true);
});

test("a login link to a file id downloads that file", async () => {
  const { job, manager } = await setup();
  const fake = fakeNextcloud({ files: [{ name: "One.zip", body: archiveBody("One") }], isDir: false, loginAfter: 1 });
  const srv = await serve(fake.handler);
  fake.setOrigin(srv.origin);
  job.start({ link: `${srv.origin}/f/55` });
  await job.idle();
  await manager.idle();
  await srv.close();
  assert.equal(job.status().state, "done");
  assert.deepEqual(fake.log.downloads, ["One.zip"]);
});

test("cancelling during the login wait stops the poll and leaves nothing behind", async () => {
  const { job } = await setup();
  const fake = fakeNextcloud({ files: [{ name: "x.zip", body: archiveBody("x") }], loginAfter: 1e9 });
  const srv = await serve(fake.handler);
  fake.setOrigin(srv.origin);
  job.start({ link: `${srv.origin}/f/1` });
  await until(() => job.status().state === "needs-login");
  await job.cancel();
  const polls = fake.log.polls;
  await new Promise((resolve) => setTimeout(resolve, 60));
  await srv.close();
  assert.equal(job.status().state, "idle");
  assert.equal(fake.log.polls, polls);
});

test("a server that names another address for the login is refused", async () => {
  const { job } = await setup();
  const srv = await serve((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ poll: { token: "t", endpoint: "http://127.0.0.2:1/poll" }, login: "http://127.0.0.2:1/login" }));
  });
  job.start({ link: `${srv.origin}/f/1` });
  await job.idle();
  await srv.close();
  assert.equal(job.status().state, "failed");
  assert.match(job.status().error, /another address/);
});
