const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const link = require("../src/modLink");

// section: helpers

// the test-only allowances, the server is plain http on the loopback address
const OPTIONS = { allowHttp: true, allowPrivate: true };
const roomy = async () => ({ ok: true });

// starts a small server, returns its origin and a closer
async function serve(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, close: () => new Promise((resolve) => server.close(resolve)), server };
}

// a fresh folder for downloads
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "mod-link-"));

// the dav answer of a share holding one file or a folder
function davAnswer(entries) {
  const responses = entries
    .map(
      (e) =>
        `<d:response><d:href>${e.href}</d:href><d:propstat><d:prop>${e.isDir ? "<d:resourcetype><d:collection/></d:resourcetype>" : `<d:getcontentlength>${e.size}</d:getcontentlength><d:resourcetype/>`}</d:prop></d:propstat></d:response>`
    )
    .join("");
  return `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${responses}</d:multistatus>`;
}

// a fake nextcloud share server, files by name, an optional password
function fakeShare({ files, password, folder = true }) {
  const seen = { auth: [] };
  const handler = (req, res) => {
    seen.auth.push(req.headers.authorization || "");
    if (password !== undefined) {
      const want = `Basic ${Buffer.from(`TOKEN123:${password}`).toString("base64")}`;
      if (req.headers.authorization !== want) {
        res.writeHead(401);
        return res.end();
      }
    }
    const prefix = "/public.php/dav/files/TOKEN123";
    if (!req.url.startsWith(prefix)) {
      res.writeHead(404);
      return res.end();
    }
    const rest = decodeURIComponent(req.url.slice(prefix.length)).replace(/^\//, "");
    if (req.method === "PROPFIND") {
      const depth = req.headers.depth;
      let list;
      if (!folder) list = [{ href: `${prefix}`, size: files[0].body.length }];
      else if (depth === "0") list = [{ href: `${prefix}/`, isDir: true }];
      else list = [{ href: `${prefix}/`, isDir: true }, ...files.map((f) => ({ href: `${prefix}/${encodeURIComponent(f.name)}`, size: f.body.length }))];
      res.writeHead(207, { "Content-Type": "application/xml" });
      return res.end(davAnswer(list));
    }
    const file = folder ? files.find((f) => f.name === rest) : files[0];
    if (!file) {
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(200, { "Content-Length": file.body.length, "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}` });
    res.end(file.body);
  };
  return { handler, seen };
}

// section: reading a link

test("parseLink sorts share, login and plain links", () => {
  assert.equal(link.parseLink("https://cloud.example.org/s/AbCdEf123").kind, "share");
  assert.equal(link.parseLink("https://cloud.example.org/s/AbCdEf123").token, "AbCdEf123");
  assert.equal(link.parseLink("https://cloud.example.org/nc/index.php/s/AbCdEf123/download").base, "/nc");
  const login = link.parseLink("https://cloud.example.org/f/2096370");
  assert.equal(login.kind, "login");
  assert.equal(login.fileId, "2096370");
  assert.equal(link.parseLink("https://files.example.org/pack.zip").kind, "plain");
});

test("parseLink refuses a bad link, a scheme that is not http and a login in the link", () => {
  assert.ok(link.parseLink("not a link").error);
  assert.ok(link.parseLink("ftp://example.org/a.zip").error);
  assert.ok(link.parseLink("https://user:pw@example.org/a.zip").error);
});

// section: private addresses

test("isPrivateAddress knows the private, loopback and link-local ranges", () => {
  for (const address of ["127.0.0.1", "10.1.2.3", "192.168.0.5", "172.16.0.1", "169.254.1.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "100.64.0.1"]) {
    assert.equal(link.isPrivateAddress(address), true, address);
  }
  for (const address of ["8.8.8.8", "93.184.216.34", "2606:4700::1111"]) assert.equal(link.isPrivateAddress(address), false, address);
});

test("a request to a private address or plain http is refused unless allowed", async () => {
  await assert.rejects(link.request({ url: "https://127.0.0.1/a.zip" }), /private address/);
  await assert.rejects(link.request({ url: "https://[::1]/a.zip" }), /private address/);
  await assert.rejects(link.request({ url: "http://example.org/a.zip" }), /Only https/);
});

// section: names

test("nameFromDisposition and cleanFileName read and clean names", () => {
  assert.equal(link.nameFromDisposition("attachment; filename=\"a b.zip\""), "a b.zip");
  assert.equal(link.nameFromDisposition("attachment; filename*=UTF-8''a%20b.zip"), "a b.zip");
  assert.equal(link.nameFromDisposition(undefined), null);
  assert.equal(link.cleanFileName("../../evil.zip"), "evil.zip");
  assert.equal(link.cleanFileName("a:b.zip"), null);
  assert.equal(link.cleanFileName(".."), null);
});

// section: a plain link

test("a plain link downloads an archive with a size and reports progress", async () => {
  const body = Buffer.alloc(5000, 7);
  const srv = await serve((req, res) => {
    res.writeHead(200, { "Content-Length": body.length });
    res.end(body);
  });
  const dir = tmp();
  const steps = [];
  const result = await link.fetchFromLink({ link: `${srv.origin}/pack.zip`, destDir: dir, maxBytes: 1e6, checkSpace: roomy, onProgress: (a, b) => steps.push([a, b]), options: OPTIONS });
  await srv.close();
  assert.deepEqual([result.ok, result.fileName, result.size], [true, "pack.zip", 5000]);
  assert.equal(fs.statSync(path.join(dir, "pack.zip")).size, 5000);
  assert.equal(steps.at(-1)[0], 5000);
});

test("a plain link without a size is refused", async () => {
  const srv = await serve((req, res) => {
    res.writeHead(200, { "Transfer-Encoding": "chunked" });
    res.write("abc");
    res.end("def");
  });
  const result = await link.fetchFromLink({ link: `${srv.origin}/pack.zip`, destDir: tmp(), maxBytes: 1e6, checkSpace: roomy, options: OPTIONS });
  await srv.close();
  assert.equal(result.ok, false);
  assert.match(result.error, /size/);
});

test("a file that is not an archive, or too big, or without space is refused", async () => {
  const srv = await serve((req, res) => {
    res.writeHead(200, { "Content-Length": 100 });
    res.end(Buffer.alloc(100));
  });
  const dir = tmp();
  const notArchive = await link.fetchFromLink({ link: `${srv.origin}/readme.txt`, destDir: dir, maxBytes: 1e6, checkSpace: roomy, options: OPTIONS });
  assert.match(notArchive.error, /zip, 7z or rar/);
  const tooBig = await link.fetchFromLink({ link: `${srv.origin}/pack.zip`, destDir: dir, maxBytes: 50, checkSpace: roomy, options: OPTIONS });
  assert.match(tooBig.error, /bigger than the limit/);
  const noSpace = await link.fetchFromLink({ link: `${srv.origin}/pack.zip`, destDir: dir, maxBytes: 1e6, checkSpace: async () => ({ ok: false, error: "Not enough disk space" }), options: OPTIONS });
  assert.equal(noSpace.error, "Not enough disk space");
  await srv.close();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("a server that sends fewer bytes than announced leaves no file", async () => {
  const srv = await serve((req, res) => {
    res.writeHead(200, { "Content-Length": 1000 });
    res.write(Buffer.alloc(100));
    setTimeout(() => res.destroy(), 20);
  });
  const dir = tmp();
  const result = await link.fetchFromLink({ link: `${srv.origin}/pack.zip`, destDir: dir, maxBytes: 1e6, checkSpace: roomy, options: OPTIONS });
  await srv.close();
  assert.equal(result.ok, false);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("a plain link with a user and a password sends them, and 401 asks for them", async () => {
  const body = Buffer.alloc(10, 1);
  const srv = await serve((req, res) => {
    if (req.headers.authorization !== `Basic ${Buffer.from("u:p").toString("base64")}`) {
      res.writeHead(401);
      return res.end();
    }
    res.writeHead(200, { "Content-Length": body.length });
    res.end(body);
  });
  const dir = tmp();
  const denied = await link.fetchFromLink({ link: `${srv.origin}/pack.zip`, destDir: dir, maxBytes: 1e6, checkSpace: roomy, options: OPTIONS });
  assert.equal(denied.needs, "password");
  const ok = await link.fetchFromLink({ link: `${srv.origin}/pack.zip`, user: "u", password: "p", destDir: dir, maxBytes: 1e6, checkSpace: roomy, options: OPTIONS });
  await srv.close();
  assert.equal(ok.ok, true);
});

test("a redirect to another host does not carry the login along", async () => {
  const seen = [];
  const other = await serve((req, res) => {
    seen.push(req.headers.authorization || "");
    res.writeHead(200, { "Content-Length": 4 });
    res.end("abcd");
  });
  const first = await serve((req, res) => {
    res.writeHead(302, { Location: `${other.origin}/pack.zip` });
    res.end();
  });
  const result = await link.fetchFromLink({ link: `${first.origin}/pack.zip`, user: "u", password: "p", destDir: tmp(), maxBytes: 1e6, checkSpace: roomy, options: OPTIONS });
  await first.close();
  await other.close();
  assert.equal(result.ok, true);
  assert.deepEqual(seen, [""]);
});

test("a redirect loop stops", async () => {
  const srv = await serve((req, res) => {
    res.writeHead(302, { Location: "/again.zip" });
    res.end();
  });
  const result = await link.fetchFromLink({ link: `${srv.origin}/pack.zip`, destDir: tmp(), maxBytes: 1e6, checkSpace: roomy, options: OPTIONS });
  await srv.close();
  assert.match(result.error, /redirects too often/);
});

// section: a nextcloud share

test("a share with one archive in its folder downloads without a choice", async () => {
  const fake = fakeShare({ files: [{ name: "BO 105.zip", body: Buffer.alloc(300, 2) }] });
  const srv = await serve(fake.handler);
  const dir = tmp();
  const result = await link.fetchFromLink({ link: `${srv.origin}/s/TOKEN123`, destDir: dir, maxBytes: 1e6, checkSpace: roomy, options: OPTIONS });
  await srv.close();
  assert.deepEqual([result.ok, result.fileName], [true, "BO 105.zip"]);
  assert.equal(fs.statSync(path.join(dir, "BO 105.zip")).size, 300);
});

test("a share folder with several archives asks for a choice, then downloads the chosen one", async () => {
  const fake = fakeShare({
    files: [
      { name: "Mods.zip", body: Buffer.alloc(10, 1) },
      { name: "CoreMods.zip", body: Buffer.alloc(20, 2) },
      { name: "notes.txt", body: Buffer.alloc(5, 3) },
    ],
  });
  const srv = await serve(fake.handler);
  const dir = tmp();
  const asked = await link.fetchFromLink({ link: `${srv.origin}/s/TOKEN123`, destDir: dir, maxBytes: 1e6, checkSpace: roomy, options: OPTIONS });
  assert.equal(asked.needs, "choice");
  assert.deepEqual(asked.choices.sort(), ["CoreMods.zip", "Mods.zip"]);
  const result = await link.fetchFromLink({ link: `${srv.origin}/s/TOKEN123`, file: "CoreMods.zip", destDir: dir, maxBytes: 1e6, checkSpace: roomy, options: OPTIONS });
  await srv.close();
  assert.deepEqual([result.ok, result.size], [true, 20]);
});

test("a share with a password asks for it, refuses a wrong one and takes the right one", async () => {
  const fake = fakeShare({ files: [{ name: "Pack.zip", body: Buffer.alloc(40, 4) }], password: "secret" });
  const srv = await serve(fake.handler);
  const dir = tmp();
  const args = { link: `${srv.origin}/s/TOKEN123`, destDir: dir, maxBytes: 1e6, checkSpace: roomy, options: OPTIONS };
  assert.equal((await link.fetchFromLink(args)).needs, "password");
  const wrong = await link.fetchFromLink({ ...args, password: "nope" });
  assert.match(wrong.error, /password is wrong/);
  const right = await link.fetchFromLink({ ...args, password: "secret" });
  await srv.close();
  assert.equal(right.ok, true);
});

test("a share that is one file downloads it by its disposition name", async () => {
  const fake = fakeShare({ files: [{ name: "Single.7z", body: Buffer.alloc(64, 5) }], folder: false });
  const srv = await serve(fake.handler);
  const result = await link.fetchFromLink({ link: `${srv.origin}/s/TOKEN123`, destDir: tmp(), maxBytes: 1e6, checkSpace: roomy, options: OPTIONS });
  await srv.close();
  assert.deepEqual([result.ok, result.fileName], [true, "Single.7z"]);
});

test("a share that is gone, or holds no archive, gives a clear error", async () => {
  const srv = await serve((req, res) => {
    res.writeHead(404);
    res.end();
  });
  const gone = await link.fetchFromLink({ link: `${srv.origin}/s/TOKEN123`, destDir: tmp(), maxBytes: 1e6, checkSpace: roomy, options: OPTIONS });
  await srv.close();
  assert.match(gone.error, /not found/);

  const fake = fakeShare({ files: [{ name: "notes.txt", body: Buffer.alloc(5) }] });
  const srv2 = await serve(fake.handler);
  const none = await link.fetchFromLink({ link: `${srv2.origin}/s/TOKEN123`, destDir: tmp(), maxBytes: 1e6, checkSpace: roomy, options: OPTIONS });
  await srv2.close();
  assert.match(none.error, /no zip, 7z or rar/);
});

// section: a login link

test("a link that needs a nextcloud login answers needs login", async () => {
  const result = await link.fetchFromLink({ link: "https://cloud.example.org/f/2096370", destDir: tmp(), maxBytes: 1e6, checkSpace: roomy });
  assert.deepEqual([result.ok, result.needs], [false, "login"]);
});
