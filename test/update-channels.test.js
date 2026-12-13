const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

// a throwaway signing key, made the trusted primary key in test.before
const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");

// signs an object the way sign-updates.js and sign-channels.js do
function sign(signed) {
  const signature = crypto.sign(null, Buffer.from(JSON.stringify(signed)), privateKey).toString("hex");
  return { ...signed, signature };
}

let updateCheck, settings, db;
let github, githubBase;
let sqlitePath;
let stateDirPath;
// what the dummy github serves, reset by every test
let world;

// an empty github: no channel record, no releases
function resetWorld() {
  world = { record: null, releases: {}, listing: [] };
}

// one version release with its signed manifest
function addRelease(version, { manifestVersion = version, signed = true } = {}) {
  const manifest = { version: manifestVersion, changelog_url: "https://example.test/c", needs_service_update: false, downloads: [] };
  world.releases[version] = { tag_name: version, assets: [{ name: "signed_updates.json", browser_download_url: `${githubBase}/manifest/${version}` }] };
  world.manifests = world.manifests || {};
  world.manifests[version] = signed ? sign(manifest) : { ...manifest, signature: "00" };
}

// publishes a channel record with the given pointers
function setRecord(pointers, sequence = 1, { signed = true } = {}) {
  const record = { sequence, signed_at: "2026-12-13T00:00:00Z", channels: pointers };
  world.record = signed ? sign(record) : { ...record, signature: "00" };
}

test.before(async () => {
  github = http.createServer((req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url.endsWith("/releases/tags/channels")) {
      if (!world.record) return send(404, {});
      return send(200, { assets: [{ name: "channels.json", browser_download_url: `${githubBase}/channels.json` }] });
    }
    if (req.url === "/channels.json") return send(200, world.record);
    const tag = req.url.match(/\/releases\/tags\/(.+)$/);
    if (tag) return world.releases[tag[1]] ? send(200, world.releases[tag[1]]) : send(404, {});
    const manifest = req.url.match(/^\/manifest\/(.+)$/);
    if (manifest) return send(200, world.manifests[manifest[1]]);
    if (req.url.endsWith("/releases")) return send(200, world.listing);
    send(404, {});
  });
  await new Promise((resolve) => github.listen(0, "127.0.0.1", resolve));
  githubBase = `http://127.0.0.1:${github.address().port}`;
  process.env.GITHUB_API_BASE_OVERRIDE = githubBase;
  sqlitePath = path.join(os.tmpdir(), `update-channels-test-${crypto.randomBytes(6).toString("hex")}.sqlite`);
  process.env.SQLITE_PATH = sqlitePath;
  // a writable state dir, so applyUpdate gets past its own first guards
  stateDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "update-channels-state-"));
  process.env.AUTH_GATE_STATE_DIR = stateDirPath;
  updateCheck = require("../src/updateCheck");
  settings = require("../src/settings");
  db = require("../src/db");
  db.prepare("UPDATE key_state SET primary_public_key_pem = ? WHERE id = 1").run(publicKey.export({ type: "spki", format: "pem" }).toString());
});

test.beforeEach(() => {
  resetWorld();
  db.prepare("DELETE FROM settings").run();
});

test.after(async () => {
  await new Promise((resolve) => github.close(resolve));
  db.close();
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(sqlitePath + suffix, { force: true });
  fs.rmSync(stateDirPath, { recursive: true, force: true });
});

test("no record: alpha follows the newest release, like before channels", async () => {
  addRelease("9.0.0-alpha");
  world.listing = [world.releases["9.0.0-alpha"]];
  const manifest = await updateCheck.fetchVerifiedManifest();
  assert.equal(manifest.version, "9.0.0-alpha");
});

test("no record: an explicit beta channel has nothing to offer and says why", async () => {
  updateCheck.setUpdateChannel("beta");
  await assert.rejects(() => updateCheck.fetchVerifiedManifest(), /No channel record.*beta/);
});

test("a record: alpha takes the newest pointer through its release tag", async () => {
  addRelease("9.1.0-alpha");
  addRelease("9.0.0-alpha");
  setRecord({ alpha: "9.1.0-alpha", beta: "9.0.0-alpha" });
  updateCheck.setUpdateChannel("alpha");
  assert.equal((await updateCheck.fetchVerifiedManifest()).version, "9.1.0-alpha");
});

test("a record: beta ignores a newer alpha pointer", async () => {
  addRelease("9.1.0-alpha");
  addRelease("9.0.0-alpha");
  setRecord({ alpha: "9.1.0-alpha", beta: "9.0.0-alpha" });
  updateCheck.setUpdateChannel("beta");
  assert.equal((await updateCheck.fetchVerifiedManifest()).version, "9.0.0-alpha");
});

test("a record: with no setting the most mature tier that has a pointer wins", async () => {
  addRelease("9.1.0-alpha");
  addRelease("9.0.0-alpha");
  setRecord({ alpha: "9.1.0-alpha", stable: "9.0.0-alpha" });
  assert.equal((await updateCheck.fetchVerifiedManifest()).version, "9.0.0-alpha");
  assert.deepEqual(updateCheck.getChannelState(), { setting: "", channel: "stable", automatic: true, available: ["alpha", "stable"] });
});

test("a record: a channel with no pointer at or above its tier offers nothing", async () => {
  addRelease("9.1.0-alpha");
  setRecord({ alpha: "9.1.0-alpha" });
  updateCheck.setUpdateChannel("stable");
  assert.equal(await updateCheck.fetchVerifiedManifest(), null);
  assert.equal(await updateCheck.checkForUpdate(), false);
  assert.equal(updateCheck.getUpdateState().available_version, null);
});

test("checkForUpdate reports an update when the channel offers a newer version", async () => {
  const current = updateCheck.getCurrentVersion();
  const newer = `${Number(current.split(".")[0]) + 1}.0.0-alpha`;
  addRelease(newer);
  setRecord({ alpha: newer });
  assert.equal(await updateCheck.checkForUpdate(), true);
  assert.equal(updateCheck.getUpdateState().available_version, newer);
});

test("a gate ahead of its channel after a switch sees no update", async () => {
  addRelease("0.0.1");
  setRecord({ alpha: "9.0.0-alpha", stable: "0.0.1" });
  updateCheck.setUpdateChannel("stable");
  assert.equal(await updateCheck.checkForUpdate(), false);
  assert.equal(updateCheck.getUpdateState().available_version, null);
});

test("a record with a bad signature is refused, and nothing is remembered from it", async () => {
  addRelease("9.0.0-alpha");
  setRecord({ alpha: "9.0.0-alpha" }, 5, { signed: false });
  await assert.rejects(() => updateCheck.fetchVerifiedManifest(), /channels\.json failed signature/);
  assert.equal(settings.getSetting("channels_sequence"), null);
});

test("a record signed by another key is refused", async () => {
  addRelease("9.0.0-alpha");
  const other = crypto.generateKeyPairSync("ed25519").privateKey;
  const signed = { sequence: 1, signed_at: "x", channels: { alpha: "9.0.0-alpha" } };
  world.record = { ...signed, signature: crypto.sign(null, Buffer.from(JSON.stringify(signed)), other).toString("hex") };
  await assert.rejects(() => updateCheck.fetchVerifiedManifest(), /failed signature/);
});

test("a lower sequence than one seen before is refused, the same one is accepted", async () => {
  addRelease("9.0.0-alpha");
  setRecord({ alpha: "9.0.0-alpha" }, 5);
  await updateCheck.fetchVerifiedManifest();
  assert.equal(settings.getSetting("channels_sequence"), "5");
  setRecord({ alpha: "9.0.0-alpha" }, 4);
  await assert.rejects(() => updateCheck.fetchVerifiedManifest(), /sequence 4, lower than the 5/);
  setRecord({ alpha: "9.0.0-alpha" }, 5);
  assert.equal((await updateCheck.fetchVerifiedManifest()).version, "9.0.0-alpha");
  setRecord({ alpha: "9.0.0-alpha" }, 6);
  await updateCheck.fetchVerifiedManifest();
  assert.equal(settings.getSetting("channels_sequence"), "6");
});

test("a pointer to a version with no release is refused and names it", async () => {
  setRecord({ alpha: "9.5.0-alpha" });
  await assert.rejects(() => updateCheck.fetchVerifiedManifest(), /alpha pointer names 9\.5\.0-alpha, but no release/);
});

test("a release whose signed manifest holds another version than the pointer is refused", async () => {
  addRelease("9.0.0-alpha", { manifestVersion: "8.0.0-alpha" });
  setRecord({ alpha: "9.0.0-alpha" });
  await assert.rejects(() => updateCheck.fetchVerifiedManifest(), /names 9\.0\.0-alpha, but that release holds 8\.0\.0-alpha/);
});

test("a release whose manifest signature is bad is refused", async () => {
  addRelease("9.0.0-alpha", { signed: false });
  setRecord({ alpha: "9.0.0-alpha" });
  await assert.rejects(() => updateCheck.fetchVerifiedManifest(), /signed_updates\.json failed signature/);
});

test("a pointer that is not a version is dropped, the others still work", async () => {
  addRelease("9.0.0-alpha");
  setRecord({ alpha: "9.0.0-alpha", beta: "newest" });
  assert.equal((await updateCheck.fetchVerifiedManifest()).version, "9.0.0-alpha");
  assert.deepEqual(updateCheck.getChannelState().available, ["alpha"]);
});

test("the record is dropped from the state once it disappears", async () => {
  addRelease("9.0.0-alpha");
  setRecord({ alpha: "9.0.0-alpha", beta: "9.0.0-alpha" });
  await updateCheck.fetchVerifiedManifest();
  assert.equal(updateCheck.getChannelState().channel, "beta");
  world.record = null;
  world.listing = [world.releases["9.0.0-alpha"]];
  await updateCheck.fetchVerifiedManifest();
  assert.equal(updateCheck.getChannelState().channel, "alpha");
});

test("setUpdateChannel takes a known channel or an empty value and nothing else", () => {
  updateCheck.setUpdateChannel("beta");
  assert.equal(updateCheck.getChannelState().setting, "beta");
  updateCheck.setUpdateChannel("");
  assert.equal(updateCheck.getChannelState().setting, "");
  assert.throws(() => updateCheck.setUpdateChannel("nightly"), /Unknown channel/);
});

test("an unknown stored channel behaves as automatic", async () => {
  addRelease("9.0.0-alpha");
  setRecord({ alpha: "9.0.0-alpha" });
  settings.setSetting("update_channel", "nightly");
  assert.equal((await updateCheck.fetchVerifiedManifest()).version, "9.0.0-alpha");
});

test("applyUpdate refuses when the channel offers nothing", async () => {
  addRelease("9.1.0-alpha");
  setRecord({ alpha: "9.1.0-alpha" });
  updateCheck.setUpdateChannel("stable");
  await assert.rejects(() => updateCheck.applyUpdate(), /no release to offer/);
});
