const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");
const { execFileSync, spawnSync } = require("node:child_process");

const SCRIPT_PATH = path.join(__dirname, "..", "scripts", "release", "check-upgrade.js");

// a stand-in previous release whose verifyManifest trusts one throwaway key
function makeBaseline(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "upgrade-test-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const pem = publicKey.export({ type: "spki", format: "pem" });
  const source = path.join(root, "source");
  fs.mkdirSync(path.join(source, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(source, "src", "updateCheck.js"),
    `const crypto = require("node:crypto");
     exports.verifyManifest = ({ signature, ...signed }) =>
       crypto.verify(null, Buffer.from(JSON.stringify(signed)), ${JSON.stringify(pem)}, Buffer.from(signature, "hex"));`
  );
  const baseline = path.join(root, "baseline");
  fs.mkdirSync(path.join(baseline, "auth-gate"), { recursive: true });
  fs.writeFileSync(path.join(baseline, "signed_updates.json"), JSON.stringify({ version: "0.0.1" }));
  execFileSync("tar", ["-czf", path.join(baseline, "auth-gate", "auth-gate-0.0.1.tar.gz"), "-C", source, "."]);
  return { root, baseline, privateKey };
}

// write a manifest signed with the given key
function writeManifest(root, privateKey) {
  const signed = { version: "0.0.2" };
  const signature = crypto.sign(null, Buffer.from(JSON.stringify(signed)), privateKey).toString("hex");
  const file = path.join(root, "new.json");
  fs.writeFileSync(file, JSON.stringify({ ...signed, signature }));
  return file;
}

// run the upgrade test script once
function run(...args) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], { encoding: "utf8" });
}

test("a manifest signed with the key the previous release trusts passes", (t) => {
  const { root, baseline, privateKey } = makeBaseline(t);

  const result = run("manifest", "--manifest", writeManifest(root, privateKey), "--baseline", baseline);

  assert.equal(result.status, 0, result.stderr);
});

test("a manifest signed with any other key fails", (t) => {
  const { root, baseline } = makeBaseline(t);
  const stranger = crypto.generateKeyPairSync("ed25519").privateKey;

  const result = run("manifest", "--manifest", writeManifest(root, stranger), "--baseline", baseline);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Wrong signing key/);
});

test("a missing baseline fails instead of passing by comparing nothing", (t) => {
  const { root } = makeBaseline(t);

  const result = run("code", "--baseline", path.join(root, "nothing"));

  assert.equal(result.status, 1);
  assert.match(result.stderr, /No baseline release/);
});
