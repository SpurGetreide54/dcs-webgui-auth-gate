// the public key a signature must match, shared by the two signing
// scripts, no db and no network so a releaser's machine can require it
// see docs/Why.md#why-does-sign-updatesjs-not-require-updatecheckjs

const fs = require("node:fs");
const path = require("node:path");
const { PRIMARY_PUBLIC_KEY_PEM } = require("../../src/keyRotationConstants");

// the durable append-only rotation log rotate-key.js writes to,
// same path it uses
const KEY_ROTATION_HISTORY_PATH = path.join(__dirname, "..", "..", "local-only", "keys", "key-rotation-history.json");

// the public key this release's signature must match: the newest
// primary rotation ever recorded, or the original hardcoded key if
// primary has never been rotated
function resolveTrustRootPem() {
  if (fs.existsSync(KEY_ROTATION_HISTORY_PATH)) {
    const history = JSON.parse(fs.readFileSync(KEY_ROTATION_HISTORY_PATH, "utf8"));
    const newestPrimaryRotation = history.filter((record) => record.rotated_slot === "primary").at(-1);
    if (newestPrimaryRotation) return newestPrimaryRotation.new_public_key_pem;
  }
  return PRIMARY_PUBLIC_KEY_PEM;
}

module.exports = { resolveTrustRootPem };
