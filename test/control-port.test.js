const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");
const { controlRequest, LOCAL_WEB_KEY } = require("../src/controlPort");

const KEY = crypto.createHash("sha256").update("DigitalCombatSimulator.com").digest();

// encrypts an answer the way a dcs server does
function encryptAnswer(value) {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv("aes-256-cbc", KEY, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return { ct: ct.toString("base64"), iv: iv.toString("base64") };
}

// a stand-in control port, the handler gets the decrypted request and returns the reply
async function startServer(handler) {
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw);
      const decipher = crypto.createDecipheriv("aes-256-cbc", KEY, Buffer.from(body.iv, "base64"));
      const request = JSON.parse(Buffer.concat([decipher.update(Buffer.from(body.ct, "base64")), decipher.final()]).toString("utf8"));
      handler(request, res);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

test("the local web key is the one the webgui uses for local clients", () => {
  assert.equal(LOCAL_WEB_KEY, "DigitalCombatSimulator.com");
});

test("controlRequest sends the uri and the extra fields, and returns the decrypted answer", async () => {
  let seen;
  const server = await startServer((request, res) => {
    seen = request;
    res.end(JSON.stringify(encryptAnswer({ players: { all: { 1: { id: 1 } } }, server_id: 1 })));
  });
  try {
    const answer = await controlRequest({ port: server.address().port, uri: "getPlayers", body: { all: true } });
    assert.deepEqual(seen, { uri: "getPlayers", all: true });
    assert.deepEqual(answer, { players: { all: { 1: { id: 1 } } }, server_id: 1 });
  } finally {
    server.close();
  }
});

test("controlRequest returns plain values such as a number or false", async () => {
  const server = await startServer((request, res) => res.end(JSON.stringify(encryptAnswer(request.uri === "getSimulatorMode" ? 4 : false))));
  try {
    assert.equal(await controlRequest({ port: server.address().port, uri: "getSimulatorMode" }), 4);
    assert.equal(await controlRequest({ port: server.address().port, uri: "getPauseState" }), false);
  } finally {
    server.close();
  }
});

test("controlRequest returns null when the reply holds no encrypted answer", async () => {
  for (const reply of ["", "{}", "not json", "null", '{"ct":1,"iv":2}']) {
    const server = await startServer((request, res) => res.end(reply));
    try {
      assert.equal(await controlRequest({ port: server.address().port, uri: "x" }), null, `reply ${JSON.stringify(reply)}`);
    } finally {
      server.close();
    }
  }
});

test("controlRequest throws on a bad status, on a reply it cannot decrypt, and on a timeout", async () => {
  const bad = await startServer((request, res) => {
    res.statusCode = 503;
    res.end();
  });
  await assert.rejects(controlRequest({ port: bad.address().port, uri: "x" }), /answered 503/);
  bad.close();

  const wrongKey = await startServer((request, res) => {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv("aes-256-cbc", crypto.randomBytes(32), iv);
    const ct = Buffer.concat([cipher.update("1"), cipher.final()]);
    res.end(JSON.stringify({ ct: ct.toString("base64"), iv: iv.toString("base64") }));
  });
  await assert.rejects(controlRequest({ port: wrongKey.address().port, uri: "x" }));
  wrongKey.close();

  const silent = await startServer(() => {});
  await assert.rejects(controlRequest({ port: silent.address().port, uri: "x", timeoutMs: 300 }));
  silent.closeAllConnections();
  silent.close();
});
