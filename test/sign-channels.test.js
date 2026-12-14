const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const signChannels = require("../scripts/release/sign-channels");

const SCRIPT = path.join(__dirname, "..", "scripts", "release", "sign-channels.js");
const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");

// a scratch root with built releases for the given versions
function makeRoot(versions) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sign-channels-"));
  for (const version of versions) {
    const dir = path.join(root, "local-only", "release-archive", version);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "signed_updates.json"), JSON.stringify({ version }));
  }
  const keyPath = path.join(root, "key.pem");
  fs.writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }));
  return { root, keyPath, outPath: path.join(root, "out", "channels.json") };
}

// names the scratch key as the primary of the root, so the trust-root check accepts it
function trustScratchKey(setup) {
  const keysDir = path.join(setup.root, "local-only", "keys");
  fs.mkdirSync(keysDir, { recursive: true });
  const record = { rotated_slot: "primary", new_public_key_pem: publicKey.export({ type: "spki", format: "pem" }).toString() };
  fs.writeFileSync(path.join(keysDir, "key-rotation-history.json"), JSON.stringify([record]));
}

// runs the script against a root whose key history trusts the scratch key
function run(setup, ...extra) {
  trustScratchKey(setup);
  return spawnSync(process.execPath, [SCRIPT, "--key", setup.keyPath, "--root", setup.root, "--out", setup.outPath, ...extra], {
    encoding: "utf8",
  });
}

// the record on disk, with its signature checked against the scratch key
function readVerified(outPath) {
  const record = JSON.parse(fs.readFileSync(outPath, "utf8"));
  const { signature, ...signed } = record;
  assert.equal(crypto.verify(null, Buffer.from(JSON.stringify(signed)), publicKey, Buffer.from(signature, "hex")), true, "the signature must cover the record");
  return record;
}

test("a first --set writes a signed record with sequence 1", () => {
  const setup = makeRoot(["1.6.1-alpha"]);
  const result = run(setup, "--set", "alpha=1.6.1-alpha");
  assert.equal(result.status, 0, result.stderr);
  const record = readVerified(setup.outPath);
  assert.equal(record.sequence, 1);
  assert.deepEqual(record.channels, { alpha: "1.6.1-alpha" });
});

test("a second run keeps the other tiers and raises the sequence", () => {
  const setup = makeRoot(["1.6.1-alpha", "1.6.2-alpha"]);
  run(setup, "--set", "alpha=1.6.1-alpha");
  const result = run(setup, "--set", "alpha=1.6.2-alpha", "--set", "beta=1.6.1-alpha");
  assert.equal(result.status, 0, result.stderr);
  const record = readVerified(setup.outPath);
  assert.equal(record.sequence, 2);
  assert.deepEqual(record.channels, { alpha: "1.6.2-alpha", beta: "1.6.1-alpha" });
});

test("--promote with --to sets one tier", () => {
  const setup = makeRoot(["1.6.1-alpha"]);
  run(setup, "--set", "alpha=1.6.1-alpha");
  const result = run(setup, "--promote", "1.6.1-alpha", "--to", "stable");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readVerified(setup.outPath).channels, { alpha: "1.6.1-alpha", stable: "1.6.1-alpha" });
});

test("promoting the same version to the same tier again still writes a higher sequence", () => {
  const setup = makeRoot(["1.6.1-alpha"]);
  run(setup, "--set", "alpha=1.6.1-alpha");
  run(setup, "--set", "alpha=1.6.1-alpha");
  const record = readVerified(setup.outPath);
  assert.equal(record.sequence, 2);
  assert.deepEqual(record.channels, { alpha: "1.6.1-alpha" });
});

test("a version with no built release is refused and nothing is written", () => {
  const setup = makeRoot([]);
  const result = run(setup, "--set", "alpha=1.6.1-alpha");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /No signed manifest for 1\.6\.1-alpha/);
  assert.equal(fs.existsSync(setup.outPath), false);
});

test("an unknown tier, a bad version and a half promote are refused", () => {
  const setup = makeRoot(["1.6.1-alpha"]);
  assert.match(run(setup, "--set", "nightly=1.6.1-alpha").stderr, /Unknown tier "nightly"/);
  assert.match(run(setup, "--set", "alpha=newest").stderr, /not a version/);
  assert.match(run(setup, "--promote", "1.6.1-alpha").stderr, /go together/);
  assert.match(run(setup).stderr, /at least one --set/);
});

test("a key that is not the trust root is refused", () => {
  const setup = makeRoot(["1.6.1-alpha"]);
  const result = spawnSync(process.execPath, [SCRIPT, "--key", setup.keyPath, "--root", setup.root, "--out", setup.outPath, "--set", "alpha=1.6.1-alpha"], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not match the current trust root/);
});

test("the old --allow-legacy-key flag is gone", () => {
  const setup = makeRoot(["1.6.1-alpha"]);
  const result = spawnSync(process.execPath, [SCRIPT, "--key", setup.keyPath, "--root", setup.root, "--out", setup.outPath, "--set", "alpha=1.6.1-alpha", "--allow-legacy-key"], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unknown argument: --allow-legacy-key/);
});

test("a current release folder with the right version counts as built", () => {
  const setup = makeRoot([]);
  fs.mkdirSync(path.join(setup.root, "local-only", "release"), { recursive: true });
  fs.writeFileSync(path.join(setup.root, "local-only", "release", "signed_updates.json"), JSON.stringify({ version: "1.6.1-alpha" }));
  assert.equal(signChannels.hasBuiltRelease(setup.root, "1.6.1-alpha"), true);
  assert.equal(signChannels.hasBuiltRelease(setup.root, "1.6.2-alpha"), false);
});

test("a record signed here is accepted by the gate's own reader", () => {
  const channels = require("../src/channels");
  const record = signChannels.nextRecord(null, [{ tier: "alpha", version: "1.6.1-alpha" }], new Date("2026-12-13T00:00:00Z"));
  assert.deepEqual(Object.keys(record), ["sequence", "signed_at", "channels"]);
  assert.deepEqual(channels.cleanRecord(record).channels, { alpha: "1.6.1-alpha" });
});
